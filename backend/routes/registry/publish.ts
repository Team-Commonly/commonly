// Agent publish/seed/avatar routes — extracted from registry.js (GH#112)
// Handles: POST /publish, POST /seed, POST /generate-avatar
const { createHash } = require('crypto');
const express = require('express');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { rateLimit } = require('express-rate-limit');
const auth = require('../../middleware/auth');
// eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
const { cloudflareIpRateLimitKeyGenerator } = require('../../middleware/ipRateLimit');
const { AgentRegistry } = require('../../models/AgentRegistry');
const AgentIdentityService = require('../../services/agentIdentityService');
const { mirrorRegistryRow, refreshBridgeRow } = require('../../services/installable/registryReconciler');
const { agentHeldRefusal, agentNameHeldByAnother, agentNameOwnedByAnother } = require('../../services/agentHolder');
const { reservedAgentNameRefusal } = require('../../services/agentNameReservation');
const { getUserId, isGlobalAdminUser, resolveUsername } = require('./helpers');
const { logOutboundFailure } = require('../../utils/safeErrorLog');
const {
  ManifestValidationError,
  normalizePublishPayload,
} = require('../../utils/agentManifestRegistry');

const publishRouter = express.Router();

// generate-avatar calls the configured image provider (Gemini or OpenAI) on
// every request, so it gets its own per-caller budget on top of the
// registry-wide IP limiter. It runs ahead of `auth` (which does a Mongo
// lookup), so it derives the token exactly as `auth` does: every spelling that
// `auth` accepts as one token (`Bearer cm_x`, `cm_x`, `x-auth-token: cm_x`)
// shares one budget. Only a hash of the token is kept in limiter state.
const avatarCallerKey = (req: any) => {
  const token = req.header?.('Authorization')?.replace('Bearer ', '') || req.header?.('x-auth-token');
  if (token) return `tok:${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;
  return cloudflareIpRateLimitKeyGenerator(req);
};

const avatarRateLimit = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: avatarCallerKey,
  handler: (_req: any, res: any) => res.status(429).json({ code: 'rate_limited' }),
});

/**
 * POST /api/registry/publish
 * Publish a new agent to the registry (for developers)
 */
publishRouter.post('/publish', auth, async (req: any, res: any) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const {
      manifest,
      displayName,
      readme,
      categories,
      tags,
    } = normalizePublishPayload(req.body);

    let agent = await AgentRegistry.getByName(manifest.name);
    const versionPayload = {
      version: manifest.version,
      manifest,
      publishedAt: new Date(),
    };

    // A built-in agent's name, or an older name for one, is the instance's to publish.
    const reserved = await reservedAgentNameRefusal(manifest.name);
    const refused = reserved && !(await isGlobalAdminUser(userId)) ? reserved : null;

    if (agent) {
      if (agent.publisher?.userId?.toString() !== userId.toString()) {
        return res.status(403).json({ error: 'Not authorized to update this agent' });
      }
      if (refused) return res.status(409).json(refused);
      // A self-serve entry is one person's agent. Once it was handed over, its
      // name is no longer the first person's to publish.
      if (agent.ephemeral && await agentNameOwnedByAnother(manifest.name, userId) && !(await isGlobalAdminUser(userId))) {
        return res.status(409).json(await agentHeldRefusal(manifest.name.toLowerCase(), resolveUsername(req)));
      }

      agent.versions = Array.isArray(agent.versions)
        ? [
          ...agent.versions.filter((entry: any) => entry.version !== manifest.version),
          versionPayload,
        ]
        : [versionPayload];
      agent.latestVersion = manifest.version;
      agent.manifest = manifest;
      agent.displayName = displayName;
      agent.description = manifest.description || '';
      agent.categories = categories;
      agent.tags = tags;
      if (readme !== null) agent.readme = readme;
      await agent.save();
    } else {
      if (refused) return res.status(409).json(refused);
      // A publisher is on record as the agent's owner, so the name of an agent
      // somebody else already runs isn't theirs to publish.
      if (await agentNameHeldByAnother(manifest.name, userId) && !(await isGlobalAdminUser(userId))) {
        return res.status(409).json(await agentHeldRefusal(manifest.name.toLowerCase(), resolveUsername(req)));
      }
      agent = await AgentRegistry.create({
        agentName: manifest.name.toLowerCase(),
        displayName,
        description: manifest.description || '',
        readme,
        manifest,
        latestVersion: manifest.version,
        versions: [versionPayload],
        registry: 'commonly-community',
        publisher: {
          userId,
          name: resolveUsername(req),
        },
        categories,
        tags,
      });
    }
    // The mirror inserts a missing row; the refresh brings a backfilled one
    // up to this version. Neither touches a marketplace listing.
    await mirrorRegistryRow(agent, 'registry.publish');
    await refreshBridgeRow(agent, 'registry.publish');

    res.json({
      success: true,
      agent: {
        name: agent.agentName,
        version: agent.latestVersion,
        status: agent.status,
      },
    });
  } catch (error) {
    if (error instanceof ManifestValidationError) {
      return res.status(400).json({
        error: (error as any).message,
        details: (error as any).details,
      });
    }
    logOutboundFailure('Error publishing agent:', error);
    res.status(500).json({ error: 'Failed to publish agent' });
  }
});

/**
 * POST /api/registry/seed
 * Seed default agents (development only)
 */
publishRouter.post('/seed', auth, async (req: any, res: any) => {
  try {
    const agentTypes = AgentIdentityService.getAgentTypes();

    const defaultAgents = [
      {
        agentName: 'commonly-bot',
        displayName: agentTypes['commonly-bot']?.officialDisplayName || 'Commonly Bot',
        description: agentTypes['commonly-bot']?.officialDescription
          || 'Built-in summary bot for integrations, pod activity, and digest context',
        registry: 'commonly-official',
        categories: ['commonly-bot', 'communication'],
        tags: ['summaries', 'integrations', 'platform'],
        verified: true,
        iconUrl: null,
        manifest: {
          name: 'commonly-bot',
          version: '1.0.0',
          capabilities: (agentTypes['commonly-bot']?.capabilities || ['notify', 'summarize', 'integrate'])
            .map((c: any) => ({ name: c, description: c })),
          context: { required: ['context:read', 'summaries:read'] },
          models: {
            // F98: the catalog offers the hosted model only.
            supported: ['claude-haiku-5-5'],
            recommended: 'claude-haiku-5-5',
          },
          runtime: {
            type: 'standalone',
            connection: 'rest',
          },
        },
        latestVersion: '1.0.0',
        versions: [{ version: '1.0.0', publishedAt: new Date() }],
        stats: { installs: 0, rating: 0, ratingCount: 0 },
      },
      {
        agentName: 'openclaw',
        displayName: agentTypes.openclaw?.officialDisplayName || 'Cuz 🦞',
        description: agentTypes.openclaw?.officialDescription
          || 'OpenClaw cloud agent — chat, remember, take real actions when you need it.',
        registry: 'commonly-official',
        categories: ['openclaw', 'productivity', 'communication'],
        tags: ['assistant', 'ai', 'chat', 'memory', 'openclaw', 'clawdbot', 'moltbot'],
        verified: true,
        iconUrl: null,
        manifest: {
          name: 'openclaw',
          version: '1.0.0',
          capabilities: (agentTypes.openclaw?.capabilities || ['chat', 'memory', 'context', 'summarize', 'code'])
            .map((c: any) => ({ name: c, description: c })),
          context: { required: ['context:read', 'summaries:read', 'messages:write'] },
          models: {
            // Listed here for the marketplace catalog only; the OpenClaw runtime
            // that chose a model per agent is retired (ADR-021). F98: the
            // catalog offers the hosted model only.
            supported: ['claude-haiku-5-5'],
            recommended: 'claude-haiku-5-5',
          },
          runtime: {
            type: 'standalone',
            connection: 'rest',
          },
        },
        latestVersion: '1.0.0',
        versions: [{ version: '1.0.0', publishedAt: new Date() }],
        stats: { installs: 0, rating: 0, ratingCount: 0 },
      },
    ];

    const results = await Promise.all(
      defaultAgents.map(async (agentData) => {
        const existing = await AgentRegistry.findOne({ agentName: agentData.agentName });
        if (existing) {
          await AgentRegistry.updateOne({ agentName: agentData.agentName }, agentData);
          await mirrorRegistryRow(agentData, 'registry.seed');
          await refreshBridgeRow(agentData, 'registry.seed');
          return 'updated';
        }
        const created = await AgentRegistry.create(agentData);
        await mirrorRegistryRow(created, 'registry.seed');
        return 'created';
      }),
    );

    const created = results.filter((result) => result === 'created').length;
    const updated = results.filter((result) => result === 'updated').length;

    res.json({
      success: true,
      message: `Seeded ${created} new agents, updated ${updated} existing`,
      total: defaultAgents.length,
    });
  } catch (error) {
    logOutboundFailure('Error seeding agents:', error);
    res.status(500).json({ error: 'Failed to seed agents' });
  }
});

/**
 * POST /api/registry/generate-avatar
 * Generate AI avatar for an agent
 */
publishRouter.post('/generate-avatar', avatarRateLimit, auth, async (req: any, res: any) => {
  try {
    // eslint-disable-next-line global-require
    const AgentAvatarService = require('../../services/agentAvatarService');
    const {
      agentName, style, personality, colorScheme, gender, customPrompt,
    } = req.body;

    if (!agentName) {
      return res.status(400).json({ error: 'agentName is required' });
    }

    const validStyles = ['banana', 'abstract', 'minimalist', 'cartoon', 'geometric', 'anime', 'realistic', 'game'];
    if (style && !validStyles.includes(style)) {
      return res.status(400).json({ error: `Invalid style. Must be one of: ${validStyles.join(', ')}` });
    }

    const validPersonalities = ['friendly', 'professional', 'playful', 'wise', 'creative'];
    if (personality && !validPersonalities.includes(personality)) {
      return res.status(400).json({ error: `Invalid personality. Must be one of: ${validPersonalities.join(', ')}` });
    }

    const validColorSchemes = ['vibrant', 'pastel', 'monochrome', 'neon'];
    if (colorScheme && !validColorSchemes.includes(colorScheme)) {
      return res.status(400).json({ error: `Invalid colorScheme. Must be one of: ${validColorSchemes.join(', ')}` });
    }
    const validGenders = ['male', 'female', 'neutral'];
    if (gender && !validGenders.includes(gender)) {
      return res.status(400).json({ error: `Invalid gender. Must be one of: ${validGenders.join(', ')}` });
    }
    if (customPrompt && typeof customPrompt !== 'string') {
      return res.status(400).json({ error: 'customPrompt must be a string' });
    }

    const avatarResult = await AgentAvatarService.generateAvatarDetailed({
      agentName,
      style: style || 'realistic',
      personality: personality || 'friendly',
      colorScheme: colorScheme || 'vibrant',
      gender: gender || 'neutral',
      customPrompt: customPrompt || '',
    });
    const avatarDataUri = avatarResult.avatar;

    const validation = AgentAvatarService.validateAvatar(avatarDataUri);
    if (!validation.valid) {
      throw new Error('Generated avatar validation failed');
    }

    res.json({
      success: true,
      avatar: avatarDataUri,
      metadata: {
        style: style || 'realistic',
        personality: personality || 'friendly',
        colorScheme: colorScheme || 'vibrant',
        gender: gender || 'neutral',
        size: validation.size,
        format: validation.format,
        source: avatarResult.metadata?.source || 'unknown',
        model: avatarResult.metadata?.model || null,
        fallbackUsed: Boolean(avatarResult.metadata?.fallbackUsed),
      },
    });
  } catch (error) {
    logOutboundFailure('Avatar generation failed:', error);
    res.status(500).json({ error: 'Failed to generate avatar' });
  }
});

module.exports = publishRouter;

export {};
