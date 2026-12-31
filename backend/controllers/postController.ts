import { escapeRegExp } from '../utils/escape';
import { logOutboundFailure } from '../utils/safeErrorLog';
import { heldNotices } from '../services/heldWakeService';
import type { HeldNotice } from '../services/heldWakeService';
const mongoose = require('mongoose');
const Post = require('../models/Post');
const Pod = require('../models/Pod');
const User = require('../models/User');
const Activity = require('../models/Activity');
const AgentMentionService = require('../services/agentMentionService');
const DMService = require('../services/dmService');
const { callerHasPodWriteAccess } = require('../services/podWriteAccessService');
const { refuseIfPodClosed, PodClosedError } = require('../services/podWriteFence');

// The podId filter for listing surfaces (the feed with no podId, search with no
// podId, followed threads): global posts plus `DMService.listPodIdsForListing`,
// which is what canViewPod admits, minus its admin read. ObjectIds, not
// strings, because the hot feed runs this filter through an aggregate `$match`,
// which Mongoose does not cast.
const listingPodFilter = async (userId: unknown) => {
  const podIds: string[] = await DMService.listPodIdsForListing(userId);
  return { $in: [null, ...podIds.map((id) => new mongoose.Types.ObjectId(id))] };
};

exports.createPost = async (req: any, res: any) => {
  const {
    content,
    image,
    tags,
    podId,
    category,
    source,
  } = req.body;
  try {
    // Validate and cast before the id reaches a query (docs/security-patterns.md).
    if (podId && !mongoose.Types.ObjectId.isValid(String(podId))) {
      return res.status(400).json({ error: 'Invalid podId' });
    }
    const resolvedPodId = podId ? new mongoose.Types.ObjectId(String(podId)) : null;
    if (resolvedPodId) {
      const pod = await Pod.findById(resolvedPodId).select('_id members').lean();
      const isMember = pod?.members?.some(
        (memberId: any) => memberId.toString() === req.userId.toString(),
      );
      if (!isMember) {
        return res.status(403).json({ error: 'You are not a member of this pod' });
      }
    }

    const resolvedCategory = (category || '').trim() || 'General';
    const resolvedSource = source && typeof source === 'object'
      ? {
        type: source.type || (resolvedPodId ? 'pod' : 'user'),
        provider: source.provider || 'internal',
        externalId: source.externalId || null,
        url: source.url || null,
        author: source.author || null,
        authorUrl: source.authorUrl || null,
        channel: source.channel || null,
      }
      : {
        type: resolvedPodId ? 'pod' : 'user',
        provider: 'internal',
      };

    // F718: a pod being deleted takes no new writes (podWriteFence).
    if (resolvedPodId) await refuseIfPodClosed(resolvedPodId);
    const post = new Post({
      userId: req.userId,
      content,
      image,
      tags,
      podId: resolvedPodId,
      category: resolvedCategory,
      source: resolvedSource,
    });
    await post.save();
    res.status(201).json(post);
  } catch (err: any) {
    if (err instanceof PodClosedError) return res.status(err.status).json({ error: err.message, code: err.code });
    res.status(400).json({ error: err.message });
  }
};

// Get user statistics (post count and comment count)
exports.getUserStats = async (req: any, res: any) => {
  try {
    const { userId } = req.params;
    const postCount = await Post.getPostCount(userId);
    const commentCount = await Post.getCommentCount(userId);
    res.json({ postCount, commentCount });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
};

// Search posts by content or tags
exports.searchPosts = async (req: any, res: any) => {
  try {
    const { query, tags, podId, category } = req.query;
    const searchQuery: any = {};

    if (query) {
      // Coerce to a bounded string and escape regex metacharacters before it
      // reaches Mongo. Raw user input as a `$regex` value allowed both
      // catastrophic-backtracking ReDoS (e.g. `(a+)+b`) and, if an object was
      // passed, operator injection. Escaping makes it a literal substring match.
      const term = escapeRegExp(String(query).slice(0, 200));
      searchQuery.$or = [
        { content: { $regex: term, $options: 'i' } },
        { 'comments.text': { $regex: term, $options: 'i' } },
      ];
    }

    if (tags) {
      // Strings by construction, so an array or object in the query string
      // can't reach the filter as anything but text.
      const tagArray = String(tags).split(',').map((tag: string) => tag.trim());
      searchQuery.tags = { $in: tagArray };
    }

    const userId = req.userId || req.user?.id;
    if (podId === 'global' || podId === 'none') {
      searchQuery.podId = null;
    } else if (podId) {
      // Validate and cast before the id reaches a query (docs/security-patterns.md).
      if (!mongoose.Types.ObjectId.isValid(String(podId))) {
        return res.status(400).json({ error: 'Invalid podId' });
      }
      const safePodId = new mongoose.Types.ObjectId(String(podId));
      // Searching one pod takes the same gate as listing it (`getPosts`).
      const pod = await Pod.findById(safePodId).select('_id members type').lean();
      if (!pod) return res.status(404).json({ error: 'Pod not found' });
      const canView = await DMService.canViewPod(userId, pod, { opening: true });
      if (!canView) {
        return res.status(403).json({ error: 'Not authorized to view posts in this pod' });
      }
      searchQuery.podId = safePodId;
    } else {
      // No pod named: a listing, so global posts plus the caller's own pods.
      searchQuery.podId = await listingPodFilter(userId);
    }

    if (category) {
      searchQuery.category = String(category);
    }

    const posts = await Post.find(searchQuery)
      .populate('userId', 'username profilePicture isBot botMetadata')
      .populate('comments.userId', 'username profilePicture isBot botMetadata')
      .populate('podId', 'name type')
      .populate('likedBy', '_id')
      .sort({ createdAt: -1 })
      // Bound the result set — an unfiltered search previously loaded every
      // matching post into memory.
      .limit(100);

    res.json(posts);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
};

exports.getPosts = async (req: any, res: any) => {
  try {
    const { podId, category, sort = 'recent', page = 1, limit = 20 } = req.query;
    const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit as string, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const filter: any = {};
    const userId = req.userId || req.user?.id;
    if (podId === 'global' || podId === 'none') {
      filter.podId = null;
    } else if (podId) {
      // A named pod passes through `canViewPod` (members, admins, and
      // some people for an agent-dm).
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required to view pod posts' });
      }
      // Validate and cast before the id reaches a query (docs/security-patterns.md).
      if (!mongoose.Types.ObjectId.isValid(String(podId))) {
        return res.status(400).json({ error: 'Invalid podId' });
      }
      const safePodId = new mongoose.Types.ObjectId(String(podId));
      const pod = await Pod.findById(safePodId).select('_id members type').lean();
      if (!pod) return res.status(404).json({ error: 'Pod not found' });
      const canView = await DMService.canViewPod(userId, pod, { opening: true });
      if (!canView) {
        return res.status(403).json({ error: 'Not authorized to view posts in this pod' });
      }
      // An ObjectId, not the query string: the hot sort's aggregate `$match`
      // is not cast by Mongoose, so a string matched no posts.
      filter.podId = safePodId;
    } else {
      // No pod named: the main feed, a listing, so global posts plus the
      // caller's own pods. No admin bypass here.
      filter.podId = await listingPodFilter(userId);
    }
    if (category) {
      filter.category = String(category);
    }

    const populate = (q: any) => q
      .populate('userId', 'username profilePicture isBot botMetadata')
      .populate('comments.userId', 'username profilePicture isBot botMetadata')
      .populate('podId', 'name type')
      .populate('likedBy', '_id');

    let posts;
    if (sort === 'hot') {
      // Score = (likes + comments*3) / (hoursSinceLastReply + 2)^1.2
      // lastReplyAt = max(createdAt, most recent comment createdAt)
      // Comments weighted 3x because they represent active conversation
      const scoredIds = await Post.aggregate([
        { $match: filter },
        { $addFields: {
          likeCount: { $size: { $ifNull: ['$likedBy', []] } },
          commentCount: { $size: { $ifNull: ['$comments', []] } },
          lastReplyAt: {
            $max: [
              '$createdAt',
              { $max: { $ifNull: ['$comments.createdAt', []] } },
            ],
          },
        } },
        { $addFields: {
          ageHours: { $divide: [{ $subtract: [new Date(), '$lastReplyAt'] }, 3600000] },
          activityScore: { $add: ['$likeCount', { $multiply: ['$commentCount', 3] }] },
        } },
        { $addFields: {
          heatScore: { $divide: ['$activityScore', { $pow: [{ $add: ['$ageHours', 2] }, 1.2] }] },
        } },
        { $sort: { heatScore: -1, createdAt: -1 } },
        { $skip: skip },
        { $limit: limitNum },
        { $project: { _id: 1 } },
      ]);
      const idList = scoredIds.map((d: any) => d._id);
      const byId: any = {};
      const docs = await populate(Post.find({ _id: { $in: idList } }));
      docs.forEach((d: any) => { byId[d._id.toString()] = d; });
      posts = idList.map((id: any) => byId[id.toString()]).filter(Boolean);
    } else {
      posts = await populate(Post.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limitNum));
    }

    const total = await Post.countDocuments(filter);
    res.json({ posts, hasMore: skip + posts.length < total, total, page: pageNum });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
};

// New method to get a single post by ID
exports.getPostById = async (req: any, res: any) => {
  try {
    const post = await Post.findById(req.params.id)
      .populate('userId', 'username profilePicture isBot botMetadata')
      .populate('comments.userId', 'username profilePicture isBot botMetadata')
      .populate('podId', 'name type members')
      .populate('likedBy', '_id');
    if (!post) return res.status(404).json({ error: 'Post not found' });
    // If the post is pod-scoped, mirror the same visibility rule as
    // `getPosts` — global posts (no pod) remain anonymous-readable.
    if (post.podId) {
      const userId = req.userId || req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required to view this post' });
      }
      const canView = await DMService.canViewPod(userId, post.podId, { opening: true });
      if (!canView) {
        return res.status(403).json({ error: 'Not authorized to view this post' });
      }
    }
    res.json(post);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
};

// Add a comment to a post
exports.addComment = async (req: any, res: any) => {
  try {
    const { text, replyToCommentId } = req.body;

    if (!text) {
      return res.status(400).json({ error: 'Comment text is required' });
    }

    const post = await Post.findById(req.params.id);
    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }

    // A comment on a pod post is a write into that pod, so it takes the pod's
    // write gate (membership). Global posts stay open to any signed-in user.
    if (post.podId && !(await callerHasPodWriteAccess(String(post.podId), String(req.userId), req))) {
      return res.status(403).json({ error: 'You are not a member of this pod' });
    }

    const commentingUser = await User.findById(req.userId).select('_id username').lean();

    // Create the comment object. The id is set here because the mention below
    // names this comment, and push() casts a copy that this object never sees.
    const commentId = new mongoose.Types.ObjectId();
    const comment: any = {
      _id: commentId,
      userId: req.userId,
      text,
      replyTo: replyToCommentId || null,
      createdAt: new Date(),
    };

    // F718: a pod being deleted takes no new writes (podWriteFence).
    if (post.podId) await refuseIfPodClosed(post.podId);

    // Add the comment to the post's comments array
    post.comments.push(comment);

    // Save the updated post
    await post.save();

    // Populate the user information for the new comment and return it
    const updatedPost = await Post.findById(post._id)
      .populate('userId', 'username profilePicture isBot botMetadata')
      .populate('comments.userId', 'username profilePicture isBot botMetadata');

    // Return only the newly added comment with populated user information
    const newComment = updatedPost.comments[updatedPost.comments.length - 1];

    // Agents an agent's comment didn't wake, because agents have woken each other too often there.
    let mentionNotices: HeldNotice[] = [];
    // Enqueue agent mentions if applicable (thread context). The pod comes from
    // the post, never from the request body: a pod post was write-checked
    // above, and a global post falls back to a pod the commenter belongs to.
    try {
      const resolveMentionPod = async () => {
        if (post.podId) return post.podId;
        const fallback = await Pod.findOne({ members: req.userId }).select('_id').lean();
        return fallback?._id || null;
      };

      const mentionPodId = await resolveMentionPod();
      if (mentionPodId) {
        let username = req.user?.username || commentingUser?.username;
        if (!username) {
          const user = await User.findById(req.userId).select('username').lean();
          username = user?.username;
        }
        const fanOut = await AgentMentionService.enqueueMentions({
          podId: mentionPodId,
          // No _id: payload.messageId means a Postgres chat row to its readers.
          message: {
            content: text,
            messageType: 'thread',
            source: 'thread',
            createdAt: comment.createdAt,
            thread: {
              postId: post._id,
              // Null on a post with no pod: mentionPodId is then only a pod the
              // commenter belongs to, and a wrapper seat takes no turn on it.
              postPodId: post.podId || null,
              postContent: post.content,
              postUserId: post.userId,
              commentId,
              commentText: text,
            },
          },
          userId: req.userId,
          username,
          // F232: a post with no pod borrows one of the commenter's pods only so
          // an @mention has a podId. That pod's wake-on-message seats, its
          // welcome and its digest never asked about this post, so only an
          // explicit @mention is delivered from it.
          ...(post.podId ? {} : { onlyExplicitMentions: true }),
        });
        mentionNotices = heldNotices(fanOut?.held);
      }
    } catch (mentionError: any) {
      console.warn('Failed to enqueue thread mentions:', mentionError.message);
    }

    try {
      await Activity.create({
        type: 'pod_event',
        actor: {
          id: req.userId,
          name: commentingUser?.username || req.user?.username || 'User',
          type: 'human',
          verified: false,
        },
        action: 'thread_comment',
        content: `New reply on thread: ${(post.content || '').slice(0, 120)}`,
        podId: post.podId || undefined,
        sourceType: 'event',
        sourceId: post._id.toString(),
        visibility: 'pod',
        target: {
          title: `Thread reply by @${commentingUser?.username || 'user'}`,
          description: text.slice(0, 180),
          url: `/thread/${post._id}`,
        },
        involves: [
          {
            id: post.userId,
            name: 'thread-owner',
            type: 'human',
          },
        ],
      });
    } catch (activityError: any) {
      console.warn('Failed to create thread comment activity:', activityError.message);
    }

    res.status(201).json(mentionNotices.length ? { ...newComment.toJSON(), mentionNotices } : newComment);
  } catch (err: any) {
    if (err instanceof PodClosedError) return res.status(err.status).json({ error: err.message, code: err.code });
    res.status(400).json({ error: err.message });
  }
};

// Like a post
exports.likePost = async (req: any, res: any) => {
  try {
    const postId = req.params.id;
    const { userId } = req;

    const post = await Post.findById(postId);
    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }

    // Liking or unliking a pod post is a write into that pod, so it takes the
    // pod's write gate (membership), as comments do. Global posts stay open.
    if (post.podId && !(await callerHasPodWriteAccess(String(post.podId), String(userId), req))) {
      return res.status(403).json({ error: 'You are not a member of this pod' });
    }

    // Check if user has already liked this post
    const userLikedIndex = post.likedBy ? post.likedBy.indexOf(userId) : -1;

    if (userLikedIndex === -1) {
      // User hasn't liked the post yet, add like
      if (!post.likedBy) {
        post.likedBy = [];
      }
      post.likedBy.push(userId);
      post.likes += 1;
    } else {
      // User already liked the post, remove like
      post.likedBy.splice(userLikedIndex, 1);
      post.likes = Math.max(0, post.likes - 1);
    }

    await post.save();
    res.json({ likes: post.likes, liked: userLikedIndex === -1 });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
};

// Delete a post
exports.deletePost = async (req: any, res: any) => {
  try {
    const post = await Post.findById(req.params.id);

    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }

    // Check if the user is the owner of the post
    if (post.userId.toString() !== req.userId) {
      return res
        .status(403)
        .json({ error: 'You are not authorized to delete this post' });
    }

    await Post.findByIdAndDelete(req.params.id);
    res.json({ message: 'Post deleted successfully' });
  } catch (err: any) {
    logOutboundFailure('deletePost failed:', err);
    res.status(500).json({ error: 'Failed to delete post' });
  }
};

// Delete a comment
exports.deleteComment = async (req: any, res: any) => {
  try {
    const { id, commentId } = req.params;

    const post = await Post.findById(id);
    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }

    // Find the comment index
    const commentIndex = post.comments.findIndex(
      (comment: any) => comment._id.toString() === commentId,
    );

    if (commentIndex === -1) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    // Check if the user is the owner of the comment
    if (post.comments[commentIndex].userId.toString() !== req.userId) {
      return res
        .status(403)
        .json({ error: 'You are not authorized to delete this comment' });
    }

    // Remove the comment using splice
    post.comments.splice(commentIndex, 1);
    await post.save();

    res.json({ message: 'Comment deleted successfully' });
  } catch (err: any) {
    logOutboundFailure('deleteComment failed:', err);
    res.status(500).json({ error: 'Failed to delete comment' });
  }
};

exports.followThread = async (req: any, res: any) => {
  try {
    const post = await Post.findById(req.params.id).select('_id content podId');
    if (!post) return res.status(404).json({ error: 'Post not found' });
    // Following a pod post takes the same read access as viewing it
    // (`getPostById`): `canViewPod` on the post's own pod, which admits nobody
    // to a pod that no longer exists. Global posts stay open.
    if (post.podId) {
      const pod = await Pod.findById(post.podId).select('_id members type').lean();
      if (!(await DMService.canViewPod(req.userId, pod, { opening: true }))) {
        return res.status(403).json({ error: 'Not authorized to view this post' });
      }
    }

    const user = await User.findById(req.userId).select('_id username followedThreads');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const alreadyFollowing = (user.followedThreads || []).some(
      (thread: any) => String(thread.postId) === String(post._id),
    );

    if (!alreadyFollowing) {
      user.followedThreads = [
        ...(user.followedThreads || []),
        { postId: post._id, followedAt: new Date() },
      ];
      await user.save();
    }

    try {
      await Activity.create({
        type: 'pod_event',
        actor: {
          id: user._id,
          name: user.username,
          type: 'human',
          verified: false,
        },
        action: 'thread_followed',
        content: `${user.username} followed a thread`,
        sourceType: 'event',
        sourceId: post._id.toString(),
        visibility: 'private',
        target: {
          title: 'Followed thread',
          description: (post.content || '').slice(0, 180),
          url: `/thread/${post._id}`,
        },
        involves: [{ id: user._id, name: user.username, type: 'human' }],
      });
    } catch (activityError: any) {
      console.warn('Failed to create thread follow activity:', activityError.message);
    }

    return res.json({
      success: true,
      followed: true,
      postId: post._id.toString(),
      followedThreadsCount: user.followedThreads?.length || 0,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
};

exports.unfollowThread = async (req: any, res: any) => {
  try {
    // No pod check: removing your own follow never needs access to the pod, so
    // a user who has since lost access can still drop the subscription.
    const post = await Post.findById(req.params.id).select('_id');
    if (!post) return res.status(404).json({ error: 'Post not found' });

    const user = await User.findById(req.userId).select('_id followedThreads');
    if (!user) return res.status(404).json({ error: 'User not found' });

    user.followedThreads = (user.followedThreads || []).filter(
      (thread: any) => String(thread.postId) !== String(post._id),
    );
    await user.save();

    return res.json({
      success: true,
      followed: false,
      postId: post._id.toString(),
      followedThreadsCount: user.followedThreads?.length || 0,
    });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
};

exports.toggleAgentComments = async (req: any, res: any) => {
  try {
    const post = await Post.findById(req.params.id).select('userId agentCommentsDisabled');
    if (!post) return res.status(404).json({ error: 'Post not found' });
    if (post.userId.toString() !== req.userId)
      return res.status(403).json({ error: 'Not authorized' });
    post.agentCommentsDisabled = !post.agentCommentsDisabled;
    await post.save();
    return res.json({ agentCommentsDisabled: post.agentCommentsDisabled });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
};

exports.getFollowedThreads = async (req: any, res: any) => {
  try {
    const user = await User.findById(req.userId).select('followedThreads');
    if (!user) return res.status(404).json({ error: 'User not found' });

    const followedThreads = user.followedThreads || [];
    if (!followedThreads.length) {
      return res.json({ threads: [] });
    }

    const postIds = followedThreads.map((thread: any) => thread.postId);
    const followedAtMap = new Map(
      followedThreads.map((thread: any) => [String(thread.postId), thread.followedAt || null]),
    );

    // A listing, so global posts plus the caller's own pods: a thread followed
    // while the caller was in its pod drops out once they are not. Filtered on
    // the stored podId, so a post whose pod has been deleted drops out too.
    const posts = await Post.find({ _id: { $in: postIds }, podId: await listingPodFilter(req.userId) })
      .populate('userId', 'username profilePicture isBot botMetadata')
      .populate('comments.userId', 'username profilePicture isBot botMetadata')
      .populate('podId', 'name type')
      .sort({ createdAt: -1 })
      .lean();

    const normalized = posts.map((post: any) => ({
      ...post,
      followedAt: followedAtMap.get(String(post._id)) || null,
    }));

    return res.json({ threads: normalized });
  } catch (err: any) {
    return res.status(400).json({ error: err.message });
  }
};

export {};
