import { Types } from 'mongoose';
import { IAgentInstallationRegistry } from '../models/AgentRegistry';
import { IAgentCredential } from '../models/AgentCredential';
import { IAppInstallation } from '../models/AppInstallation';
import { IUser } from '../models/User';

declare global {
  namespace Express {
    interface Request {
      // Set by auth.js
      userId?: string;
      user?: { id: string; username?: string; email?: string; role?: string };
      authType?: 'jwt' | 'apiToken' | 'deviceToken';
      // Set by auth.ts when a cm_ user/device token belongs to a bot User (F149).
      botCaller?: { username?: string; botMetadata?: { agentName?: string; instanceId?: string } };
      deviceTokenHash?: string;
      sessionStartedAt?: number;
      sessionTokenVersion?: number;
      apiTokenScopes?: string[];
      apiTokenCreatedAt?: Date | null;

      // Set by agentRuntimeAuth.js
      agentUser?: IUser;
      // TASK-094: the per-token rate-limit bucket (agentRateLimit.ts reads
      // this; before it was set nothing keyed the limiter per token) and the
      // credential row behind the bearer.
      agentTokenHash?: string;
      agentCredential?: IAgentCredential | null;
      // F597: which store authenticated the bearer, for the long-poll's
      // re-check (agentRuntimeAuth.recheckHeldRuntimeAuth).
      agentAuthPath?: 'user' | 'installation';
      agentInstallation?: IAgentInstallationRegistry | null;
      agentInstallations?: IAgentInstallationRegistry[];
      agentAuthorizedPodIds?: string[];
      // F799: when agentRuntimeAuth began, before any read that authorized
      // the request. The memory write fence compares it with memoryClearedAt.
      agentAuthAt?: Date;

      // Set by appAuth.js
      appInstallation?: IAppInstallation;
    }
  }
}

export {};
