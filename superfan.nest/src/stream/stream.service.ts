// streaming.service.ts
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { OAuth2Client } from 'google-auth-library';
import { google, youtube_v3 } from 'googleapis';
import keys from '../../credentials.json';
import { ElasticsearchService } from '../elasticsearch/elasticsearch.service';
import { Role } from '../common/enums/role.enum';
import { RedisService } from '../mail/redis.service';
import { NotificationService } from '../notification/notification.service';
import { prisma } from '../prisma/prisma';
import { QuizService } from '../quiz/quiz.service';

export interface StreamSession {
  broadcastId: string;
  streamId: string;
  rtmpUrl: string;
  streamKey: string;
  streamUrl: string;
}

@Injectable()
export class StreamingService {
  private readonly logger = new Logger(StreamingService.name);
  private readonly defaultAvatarUrl =
    this.configService.get<string>('DEFAULT_AVATAR_URL') ||
    'https://ui-avatars.com/api/?name=User&background=e5e7eb&color=111827';

  private toHttpsAvatarUrl(value?: string | null, displayName?: string): string {
    const raw = String(value ?? '').trim();
    const fallbackName = encodeURIComponent((displayName || 'User').slice(0, 40));
    const fallback = `https://ui-avatars.com/api/?name=${fallbackName}&background=e5e7eb&color=111827`;
    if (!raw) return fallback;
    if (raw.startsWith('https://')) return raw;
    if (raw.startsWith('//')) return `https:${raw}`;
    if (raw.startsWith('http://')) return raw.replace(/^http:\/\//i, 'https://');

    const cdnBase = (
      this.configService.get<string>('CDN_BASE_URL') ||
      this.configService.get<string>('NEXT_PUBLIC_CDN_URL') ||
      this.configService.get<string>('FILE_CDN_BASE_URL') ||
      ''
    ).replace(/\/+$/, '');
    if (cdnBase && !raw.includes('://')) {
      return `${cdnBase}/${raw.replace(/^\/+/, '')}`;
    }
    // Bare host/path like "cdn.example.com/a.png"
    if (/^[a-z0-9.-]+\.[a-z]{2,}([/:?]|$)/i.test(raw)) {
      return `https://${raw.replace(/^\/+/, '')}`;
    }
    return fallback;
  }

  private buildDisplayName(user?: {
    firstName?: string | null;
    lastName?: string | null;
    username?: string | null;
  }, fallbackUserId?: number): string {
    const fullName = `${user?.firstName || ''} ${user?.lastName || ''}`.trim();
    if (fullName) return fullName;
    if (user?.username) return user.username;
    return fallbackUserId ? `User${fallbackUserId}` : 'User';
  }

  private async getUserPublicProfile(userId: number): Promise<{
    id: number;
    displayName: string;
    avatarUrl: string;
    username: string;
    firstName?: string;
    lastName?: string;
    profilePicture?: string | null;
    roleName?: string | null;
  }> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        username: true,
        profilePicture: true,
        roleName: true,
      },
    });

    const displayName = this.buildDisplayName(user || undefined, userId);
    return {
      id: userId,
      displayName,
      avatarUrl: this.toHttpsAvatarUrl(user?.profilePicture, displayName),
      username: user?.username || displayName,
      firstName: user?.firstName || undefined,
      lastName: user?.lastName || undefined,
      profilePicture: user?.profilePicture,
      roleName: user?.roleName || undefined,
    };
  }

  private toCommentBroadcastPayload(
    comment: Record<string, any>,
    author: {
      displayName: string;
      avatarUrl: string;
      username: string;
      firstName?: string;
      lastName?: string;
      roleName?: string;
    },
    extras?: Record<string, unknown>,
  ) {
    const createdAt =
      comment.createdAt instanceof Date
        ? comment.createdAt.toISOString()
        : comment.createdAt;
    const updatedAt =
      comment.updatedAt instanceof Date
        ? comment.updatedAt.toISOString()
        : comment.updatedAt;

    return {
      id: comment.id,
      streamId: comment.streamId,
      userId: comment.userId,
      message: comment.message,
      likesCount: comment.likesCount ?? 0,
      reportsCount: comment.reportsCount ?? 0,
      isDeleted: Boolean(comment.isDeleted),
      liveQuizId: comment.liveQuizId ?? null,
      ...(comment.liveQuizMeta ? { liveQuizMeta: comment.liveQuizMeta } : {}),
      createdAt,
      updatedAt,
      parentCommentId:
        comment.parentCommentId ?? comment.parentId ?? comment.commentId ?? null,
      rootCommentId: comment.rootCommentId ?? comment.rootId ?? comment.id,
      depth: comment.depth ?? 0,
      replyToUserId: comment.replyToUserId ?? null,
      displayName: author.displayName,
      username: author.username,
      firstName: author.firstName,
      lastName: author.lastName,
      roleName: author.roleName,
      name: author.displayName,
      fullName: author.displayName,
      avatarUrl: author.avatarUrl,
      image: author.avatarUrl,
      profileImage: author.avatarUrl,
      avatar: author.avatarUrl,
      profilePicture: author.avatarUrl,
      user: {
        id: comment.userId,
        firstName: author.firstName,
        lastName: author.lastName,
        username: author.username,
        displayName: author.displayName,
        avatarUrl: author.avatarUrl,
        profileImage: author.avatarUrl,
        profilePicture: author.avatarUrl,
        roleName: author.roleName,
      },
      ...extras,
    };
  }

  private async applyViewerLikeState(
    comments: any[],
    viewerUserId?: number | null,
  ): Promise<any[]> {
    const safeViewerUserId = Number(viewerUserId);
    if (!Number.isFinite(safeViewerUserId) || safeViewerUserId <= 0) {
      return comments;
    }

    const commentIds = this.collectCommentIds(comments)
      .filter((id): id is number => Number.isFinite(id) && id > 0);

    const likedComments = commentIds.length
      ? await prisma.commentLike.findMany({
          where: {
            userId: safeViewerUserId,
            commentId: { in: commentIds },
          },
          select: { commentId: true },
        })
      : [];

    const likedCommentIds = new Set(
      likedComments.map((entry) => String(entry.commentId)),
    );

    return comments.map((comment) =>
      this.applyLikeStateToCommentTree(comment, likedCommentIds),
    );
  }

  private collectCommentIds(comments: any[]): number[] {
    return comments.flatMap((comment) => {
      const currentId = Number(comment?.id);
      const current = Number.isFinite(currentId) && currentId > 0 ? [currentId] : [];
      const children = Array.isArray(comment?.replies)
        ? this.collectCommentIds(comment.replies)
        : [];
      return [...current, ...children];
    });
  }

  private applyLikeStateToCommentTree(
    comment: any,
    likedCommentIds: Set<string>,
  ): any {
    const isLiked = likedCommentIds.has(String(comment?.id));
    const replies = Array.isArray(comment?.replies)
      ? comment.replies.map((reply: any) =>
          this.applyLikeStateToCommentTree(reply, likedCommentIds),
        )
      : [];

    return {
      ...comment,
      liked: isLiked,
      isLiked,
      replies,
    };
  }

  private async invalidateCommentCaches(streamId?: number | null) {
    const deletions = ['stream:global:comments'];
    if (Number.isFinite(Number(streamId)) && Number(streamId) > 0) {
      deletions.unshift(`stream:${Number(streamId)}:comments`);
    }
    await Promise.all(deletions.map((cacheKey) => this.redis.del(cacheKey)));
  }

  private async getCommentNodeOrThrow(commentId: number) {
    const comment = await prisma.streamComment.findUnique({
      where: { id: commentId },
      select: {
        id: true,
        streamId: true,
        userId: true,
        parentId: true,
        rootId: true,
        replyToUserId: true,
        depth: true,
        message: true,
        likesCount: true,
        reportsCount: true,
        isDeleted: true,
        isPinned: true,
        isWinner: true,
        winAmount: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!comment || comment.isDeleted) {
      throw new NotFoundException(`Comment with ID ${commentId} not found.`);
    }

    return comment;
  }

  private async getCommentSubtreeIds(commentId: number): Promise<number[]> {
    const rows = await prisma.$queryRaw<Array<{ id: number }>>`
      WITH RECURSIVE comment_tree AS (
        SELECT id
        FROM "StreamComment"
        WHERE id = ${commentId}
        UNION ALL
        SELECT child.id
        FROM "StreamComment" child
        INNER JOIN comment_tree parent_tree ON child."parentId" = parent_tree.id
      )
      SELECT id FROM comment_tree
    `;

    return rows
      .map((row) => Number(row.id))
      .filter((id): id is number => Number.isFinite(id) && id > 0);
  }

  private buildCommentTree(comments: Array<Record<string, any>>) {
    const byId = new Map<string, any>();
    const roots: any[] = [];

    const sorted = [...comments].sort((left, right) => {
      const leftDepth = Number(left.depth ?? 0);
      const rightDepth = Number(right.depth ?? 0);
      if (leftDepth !== rightDepth) return leftDepth - rightDepth;
      return (
        new Date(String(left.createdAt)).getTime() -
        new Date(String(right.createdAt)).getTime()
      );
    });

    for (const entry of sorted) {
      const current: any = {
        ...entry,
        replies: [],
      };
      byId.set(String(current.id), current);

      if (current.parentCommentId) {
        const parent = byId.get(String(current.parentCommentId));
        if (parent) {
          parent.replies = [...(Array.isArray(parent.replies) ? parent.replies : []), current];
          continue;
        }
      }

      roots.push(current);
    }

    return roots
      .map((root) => this.sortNestedReplies(root))
      .sort((left, right) => {
        const leftPinned = left.isPinned ? 1 : 0;
        const rightPinned = right.isPinned ? 1 : 0;
        if (leftPinned !== rightPinned) return rightPinned - leftPinned;
        return (
          new Date(String(right.createdAt)).getTime() -
          new Date(String(left.createdAt)).getTime()
        );
      });
  }

  private sortNestedReplies(comment: any) {
    const replies = Array.isArray(comment.replies)
      ? comment.replies
          .map((reply: any) => this.sortNestedReplies(reply))
          .sort(
            (left: any, right: any) =>
              new Date(String(left.createdAt)).getTime() -
              new Date(String(right.createdAt)).getTime(),
          )
      : [];

    return {
      ...comment,
      replies,
    };
  }

  private enrichCommentTree(
    comment: Record<string, any>,
    userMap: Map<number, Record<string, unknown>>,
  ) {
    const author =
      userMap.get(comment.userId) || {
        displayName: `User${comment.userId}`,
        profilePicture: this.toHttpsAvatarUrl(null, `User${comment.userId}`),
        avatarUrl: this.toHttpsAvatarUrl(null, `User${comment.userId}`),
        username: `User${comment.userId}`,
        firstName: undefined as string | undefined,
        lastName: undefined as string | undefined,
        roleName: undefined as string | undefined,
      };

    const replies = Array.isArray(comment.replies)
      ? comment.replies.map((reply) => this.enrichCommentTree(reply, userMap))
      : [];

    return {
      ...comment,
      replies,
      displayName: author.displayName,
      avatarUrl: author.avatarUrl,
      profilePicture: author.profilePicture,
      username: author.username,
      firstName: author.firstName,
      lastName: author.lastName,
      roleName: author.roleName,
      name: author.displayName,
      fullName: author.displayName,
      image: author.avatarUrl,
      profileImage: author.avatarUrl,
      avatar: author.avatarUrl,
      user: {
        id: comment.userId,
        firstName: author.firstName,
        lastName: author.lastName,
        username: author.username,
        displayName: author.displayName,
        avatarUrl: author.avatarUrl,
        profilePicture: author.profilePicture,
        roleName: author.roleName,
      },
    };
  }

  private readonly SCOPES = [
    'https://www.googleapis.com/auth/youtube',
    'https://www.googleapis.com/auth/youtube.force-ssl',
    'https://www.googleapis.com/auth/youtube.readonly',
    'https://www.googleapis.com/auth/youtube.upload',
    'openid',
  ];

  private oauth2Client: OAuth2Client;
  private youtube: youtube_v3.Youtube;
  private youtubeTokensLoaded = false;

  constructor(
    private readonly configService: ConfigService,
    private readonly notificationService: NotificationService,
    private readonly redis: RedisService,
    private readonly quizService: QuizService,
    private readonly elasticSearch: ElasticsearchService,
  ) {
    this.initialize();
    this.logger.log('YouTube service initialized successfully');
  }

  private normalizeQuizOption(value: unknown): string {
    return String(value ?? '').trim().toLowerCase();
  }

  private extractLiveQuizOptions(liveQuiz: any): string[] {
    const quiz = liveQuiz?.data?.data ?? liveQuiz?.data ?? liveQuiz ?? {};
    const options = quiz?.options;

    return Array.isArray(options) ? options.map((option) => String(option)) : [];
  }

  private getOngoingLiveQuizIds(ongoingQuiz: any): string[] {
    const quizIds = Array.isArray(ongoingQuiz.quizIds) ? ongoingQuiz.quizIds : [];
    const questions = Array.isArray(ongoingQuiz.questions) ? ongoingQuiz.questions : [];
    const questionQuizIds = questions
      .map((question) => question?.quizId)
      .filter(Boolean);

    return [...new Set([...quizIds, ...questionQuizIds])];
  }

  private async submitLiveQuizAnswerFromMessage(
    streamId: number,
    message: string,
    userId: number,
  ): Promise<void> {
    const selectedAnswer = String(message ?? '').trim();

    if (!selectedAnswer) {
      return;
    }

    const ongoingQuiz = await prisma.ongoingLiveQuiz.findFirst({
      where: {
        streamId,
        userId: String(userId),
        completed: false,
      },
    });

    if (!ongoingQuiz) {
      return;
    }

    const normalizedAnswer = this.normalizeQuizOption(selectedAnswer);
    const quizIds = this.getOngoingLiveQuizIds(ongoingQuiz);

    for (const quizId of quizIds) {
      const liveQuiz = await this.quizService.getLiveQuiz(quizId);
      const options = this.extractLiveQuizOptions(liveQuiz);
      const matchedOption = options.find(
        (option) => this.normalizeQuizOption(option) === normalizedAnswer,
      );

      if (!matchedOption) {
        continue;
      }

      await this.quizService.updateLiveQuizAnswer({
        userId: String(userId),
        quizId,
        selectedAnswer: matchedOption,
      });

      await this.quizService.submitLiveQuiz(String(userId));
      return;
    }
  }

  private async hasSubmittedLiveQuizForStream(
    streamId: number,
    userId: number,
  ): Promise<boolean> {
    const completedQuiz = await prisma.ongoingLiveQuiz.findFirst({
      where: {
        streamId,
        userId: String(userId),
        completed: true,
      },
      select: { id: true },
    });

    return Boolean(completedQuiz);
  }

  private initialize() {
    const configuredRedirectUri =
      this.configService.get<string>('YOUTUBE_REDIRECT_URI');
    const clientId =
      this.configService.get<string>('YOUTUBE_CLIENT_ID') || keys.web?.client_id;
    const clientSecret =
      this.configService.get<string>('YOUTUBE_CLIENT_SECRET') || keys.web?.client_secret;

    const redirectUri =
      configuredRedirectUri ||
      keys.web?.redirect_uris?.[0] ||
      (keys.web as any)?.redirectUri;

    if (!clientId || !clientSecret || !redirectUri) {
      throw new Error(
        'Missing YouTube OAuth credentials. Provide YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, and YOUTUBE_REDIRECT_URI in env, or supply credentials.json',
      );
    }

    this.oauth2Client = new google.auth.OAuth2(
      clientId,
      clientSecret,
      redirectUri,
    );

    /**
     * Load tokens from env
     */
    const accessToken =
      this.configService.get<string>('YOUTUBE_ACCESS_TOKEN');

    const refreshToken =
      this.configService.get<string>('YOUTUBE_REFRESH_TOKEN');

    if (accessToken || refreshToken) {
      this.oauth2Client.setCredentials({
        access_token: accessToken,
        refresh_token: refreshToken,
      });

      this.logger.log('OAuth credentials loaded');
    } else {
      this.logger.warn(
        'YouTube OAuth tokens are not configured. Authenticate first.',
      );
    }

    /**
     * Apply auth globally and initialize YouTube API
     */
    google.options({ auth: this.oauth2Client });

    this.youtube = google.youtube({
      version: 'v3',
      auth: this.oauth2Client,
    });

    this.logger.log('YouTube service initialized');
  }

  private async loadStoredOAuthCredentials(): Promise<void> {
    if (this.youtubeTokensLoaded) {
      return;
    }

    // const accessToken = this.configService.get<string>('YOUTUBE_ACCESS_TOKEN');
    // const refreshToken = this.configService.get<string>('YOUTUBE_REFRESH_TOKEN');

    // Always provide an object to setCredentials so oauth2Client.credentials
    // is never undefined (prevents reading properties of undefined).
    let credentials: {
      access_token?: string;
      refresh_token?: string;
      expiry_date?: number;
      scope?: string;
      token_type?: string;
    } = {};

    const storedToken = await prisma.youTubeToken.findUnique({
      where: { service: 'youtube' },
    });

    if (storedToken) {
      credentials = {
        access_token: storedToken.accessToken ?? undefined,
        refresh_token: storedToken.refreshToken ?? undefined,
        expiry_date: storedToken.expiryDate?.getTime(),
        scope: storedToken.scope ?? undefined,
        token_type: storedToken.tokenType ?? undefined,
      };
    } else {
      // Fallback to environment-configured tokens if DB entry is missing
      const accessToken = this.configService.get<string>('YOUTUBE_ACCESS_TOKEN');
      const refreshToken = this.configService.get<string>('YOUTUBE_REFRESH_TOKEN');

      if (accessToken || refreshToken) {
        credentials = {
          access_token: accessToken ?? undefined,
          refresh_token: refreshToken ?? undefined,
        };
      }
    }

    this.oauth2Client.setCredentials(credentials);

    this.youtubeTokensLoaded = true;
  }

  async persistYoutubeTokens(tokens: {
    access_token?: string;
    refresh_token?: string;
    expiry_date?: number;
    scope?: string;
    service?: string;
    token_type?: string;
  }): Promise<void> {
    const serviceName = tokens.service || 'youtube';
    const updateData: any = {
      accessToken: tokens.access_token,
      expiryDate: tokens.expiry_date ? new Date(tokens.expiry_date) : undefined,
      scope: tokens.scope,
      tokenType: tokens.token_type,
    };
    if (tokens.refresh_token) {
      updateData.refreshToken = tokens.refresh_token;
    }

    await prisma.youTubeToken.upsert({
      where: { service: serviceName },
      create: {
        service: serviceName,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiryDate: tokens.expiry_date ? new Date(tokens.expiry_date) : undefined,
        scope: tokens.scope,
        tokenType: tokens.token_type,
      },
      update: updateData,
    });

    const currentCreds = this.oauth2Client?.credentials || {};
    this.oauth2Client.setCredentials({
      access_token: tokens.access_token || currentCreds.access_token,
      refresh_token: tokens.refresh_token || currentCreds.refresh_token,
      expiry_date: tokens.expiry_date || currentCreds.expiry_date,
      scope: tokens.scope || currentCreds.scope,
      token_type: tokens.token_type || currentCreds.token_type,
    });
    this.youtubeTokensLoaded = true;
  }

  /**
   * STEP 1
   * Generate Google OAuth consent URL
   */
  generateAuthUrl(): string {
    return this.oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: this.SCOPES,
    });
  }

  /**
   * STEP 2
   * Exchange code for tokens
   */
  async handleOAuthCallback(code: string) {
    try {
      const { tokens } = await this.oauth2Client.getToken(code);

      if (!tokens.access_token) {
        throw new Error('No access token returned');
      }

      /**
       * Save credentials
       */
      this.oauth2Client.setCredentials(tokens);
      await this.persistYoutubeTokens(tokens);

      this.logger.log('OAuth callback successful');

      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiryDate: tokens.expiry_date,
        scope: tokens.scope,
        tokenType: tokens.token_type,
      };
    } catch (error) {
      this.logger.error(error);

      throw new InternalServerErrorException(
        `Failed to exchange code for token: ${error.message}`,
      );
    }
  }

  /**
   * Set tokens manually
   * Useful when loading from DB
   */
  setCredentials(tokens: {
    access_token?: string;
    refresh_token?: string;
  }) {
    this.oauth2Client.setCredentials(tokens);
  }

  /**
   * Refresh access token
   */
  async refreshAccessToken(refreshToken: string) {
    try {
      this.oauth2Client.setCredentials({
        refresh_token: refreshToken,
      });

      const { token } = await this.oauth2Client.getAccessToken();

      if (token) {
        await this.persistYoutubeTokens({
          access_token: token,
          refresh_token: refreshToken,
          expiry_date: this.oauth2Client.credentials.expiry_date,
          scope: this.oauth2Client.credentials.scope,
          token_type: this.oauth2Client.credentials.token_type,
        });
      }

      return {
        accessToken: token,
      };
    } catch (error) {
      throw new InternalServerErrorException(
        `Failed to refresh access token: ${error.message}`,
      );
    }
  }

  /**
   * Ensure valid access token, refresh if needed
   */
  async ensureValidToken(): Promise<void> {
    try {
      await this.loadStoredOAuthCredentials();
      const credentials = this.oauth2Client.credentials;

      if (!credentials.access_token && !credentials.refresh_token) {
        throw new ForbiddenException(
          'YouTube OAuth tokens are not configured. Authenticate first.',
        );
      }

      if (
        credentials.expiry_date &&
        credentials.expiry_date <= Date.now()
      ) {
        if (!credentials.refresh_token) {
          throw new ForbiddenException(
            'YouTube access token expired and no refresh token is available.',
          );
        }

        this.logger.log('Token expired, refreshing...');
        const { token } = await this.oauth2Client.getAccessToken();
        this.logger.log('Token refreshed successfully');

        if (!token) {
          throw new ForbiddenException(
            'Failed to refresh YouTube access token.',
          );
        }

        await this.persistYoutubeTokens({
          access_token: token,
          refresh_token: credentials.refresh_token,
          expiry_date: this.oauth2Client.credentials.expiry_date,
          scope: this.oauth2Client.credentials.scope,
          token_type: this.oauth2Client.credentials.token_type,
          service: 'youtube',
        });
      }
    } catch (error) {
      this.logger.error(`Failed to refresh token: ${error.message}`);
      if (error instanceof ForbiddenException) {
        throw error;
      }

      throw new ForbiddenException(
        `Failed to validate YouTube OAuth token: ${error.message}`,
      );
    }
  }


  /**
   * Create YouTube Live Broadcast (Nest YouTube client — Go is independent)
   */
  async createBroadcast(
    title: string,
    privacyStatus: 'public' | 'private' | 'unlisted' = 'public',
  ): Promise<any> {
    try {
      await this.ensureValidToken();
      this.logger.log(`Creating broadcast via Nest YouTube client: ${title}`);

      const scheduledStartTime = new Date(Date.now() + 60_000).toISOString();
      const snippet = {
        title,
        description: '',
        scheduledStartTime,
      };
      const status = {
        privacyStatus,
        selfDeclaredMadeForKids: false,
      };

      let broadcast: any;
      try {
        const response = await this.youtube.liveBroadcasts.insert({
          part: ['snippet', 'status', 'contentDetails'],
          requestBody: {
            snippet,
            status,
            contentDetails: {
              enableEmbed: true,
              enableDvr: true,
              recordFromStart: true,
              enableClosedCaptions: false,
              enableAutoStart: false,
              enableAutoStop: false,
              monitorStream: {
                enableMonitorStream: true,
                broadcastStreamDelayMs: 0,
              },
            },
          },
        });
        broadcast = response.data;
      } catch (insertError: any) {
        if (!this.isInvalidEmbedSettingError(insertError)) {
          throw insertError;
        }

        this.logger.warn(
          'YouTube rejected enableEmbed on broadcast create; retrying without contentDetails',
        );

        const fallbackResponse = await this.youtube.liveBroadcasts.insert({
          part: ['snippet', 'status'],
          requestBody: {
            snippet,
            status,
          },
        });
        broadcast = fallbackResponse.data;
      }

      if (broadcast?.id) {
        await this.ensureVideoEmbeddable(broadcast.id);
      }

      this.logger.log(`Broadcast created: ${broadcast.id}`);
      return broadcast;
    } catch (error: any) {
      this.logger.error(error);
      if (error instanceof ForbiddenException) {
        throw error;
      }
      if (error?.code === 401 || error?.code === 403 || error?.response?.status === 401 || error?.response?.status === 403) {
        throw new ForbiddenException(
          `YouTube authorization failed: ${error?.message || 'Authentication required'}`,
        );
      }
      throw new InternalServerErrorException(
        `Failed to create broadcast: ${error.message}`,
      );
    }
  }

  /**
   * Create stream + bind to broadcast (Nest YouTube client)
   */
  async setupStream(
    broadcastId: string,
    title: string,
  ): Promise<StreamSession> {
    try {
      await this.ensureValidToken();
      this.logger.log(`Setting up stream for ${broadcastId} via Nest YouTube client`);

      const streamRes = await this.youtube.liveStreams.insert({
        part: ['snippet', 'cdn'],
        requestBody: {
          snippet: { title },
          cdn: {
            frameRate: '30fps',
            ingestionType: 'rtmp',
            resolution: '720p',
          },
        },
      });

      const streamId = streamRes.data.id!;
      await this.youtube.liveBroadcasts.bind({
        id: broadcastId,
        part: ['id', 'contentDetails'],
        streamId,
      });

      const ingestionInfo = streamRes.data.cdn?.ingestionInfo;
      const rtmpUrl = ingestionInfo?.ingestionAddress || '';
      const streamKey = ingestionInfo?.streamName || '';

      await this.ensureVideoEmbeddable(broadcastId);

      const session: StreamSession = {
        broadcastId,
        streamId,
        rtmpUrl,
        streamKey,
        streamUrl: `${rtmpUrl}/${streamKey}`,
      };

      this.logger.log(`RTMP URL: ${session.streamUrl}`);
      return session;
    } catch (error: any) {
      this.logger.error(error);
      if (error instanceof ForbiddenException) {
        throw error;
      }
      if (error?.code === 401 || error?.code === 403 || error?.response?.status === 401 || error?.response?.status === 403) {
        throw new ForbiddenException(
          `YouTube authorization failed: ${error?.message || 'Authentication required'}`,
        );
      }
      throw new InternalServerErrorException(
        `Failed to setup stream: ${error.message}`,
      );
    }
  }

  /**
   * Create full stream session
   */
  
// network_platform,
// stream_title,
// streamURL,
// status enum live, pre-recorded,
// scheduledDate, 05/16/2026, 10:15:00
// category: gaming
// thumbnail URL,
// description

  // async startStream(
  //   userId: number,
  //   title: string,
  //   description?: string,
  //   network_platform?: string,
  //   stream_url?: string,
  //   status?: 'live' | 'pre-recorded',
  //   scheduledDate?: Date,
  //   category?: string,
  //   thumbnailUrl?: string,
  //   liveTiming?: string,
  //   preRecordedTiming?: string,
  //   recordedVideoUrl?: string,
  //   duration?: string,
  //   options?: {
  //     privacyStatus?: 'public' | 'private' | 'unlisted';
  //   },
  // ): Promise<StreamSession> {
  //   // check that userId starting a quiz if a superadmin or subadmin user.
  //   let check_user = await prisma.user.findUnique({
  //     where: {
  //       id: userId,
  //     },
  //     select: {
  //       id: true,
  //       roleName: true,
  //     },
  //   });
  //     if (!check_user) {
  //       throw new InternalServerErrorException(
  //         `User not found`,
  //       );
  //     }

  //     if(check_user.roleName !== 'superadmin' && check_user.roleName !== 'subadmin') {
  //       throw new InternalServerErrorException(
  //         `Unauthorized`,
  //       );
  //     }

  //   const broadcast = await this.createBroadcast(
  //     title,
  //     options?.privacyStatus,
  //   );
  //   const setup_stream = await this.setupStream(broadcast.id!, title);


  //   let createStream = await prisma.stream.create({
  //     data: {
  //       title,
  //       description,
  //       userId,
  //       privacyStatus: options?.privacyStatus,
  //       networkPlatform: network_platform,
  //       status: status,
  //       scheduledDate,
  //       liveTiming,
  //       preRecordedTiming,
  //       recordedVideoUrl,
  //       duration,
  //       category,
  //       thumbnailUrl,
  //       broadcastId: broadcast.id!,
  //       streamId: setup_stream.streamId,
  //       rtmpUrl: setup_stream.rtmpUrl,
  //       streamKey: setup_stream.streamKey,
  //       streamUrl: setup_stream.streamUrl || stream_url,
  //     },
  //   });

  //   return createStream;
  // }

  async startStream(
  userId: number,
  title: string,
  description?: string,
  network_platform?: string,
  stream_url?: string,
  status?: 'live' | 'pre-recorded',
  scheduledDate?: Date,
  category?: string,
  thumbnailUrl?: string,
  liveTiming?: 'going_now' | 'schedule_for_later',
  preRecordedTiming?: 'available_now' | 'schedule_for_later',
  recordedVideoUrl?: string,
  duration?: string,
  options?: {
    privacyStatus?: 'public' | 'private' | 'unlisted';
    broadcastId?: string;
  },
): Promise<StreamSession> {
  const checkUser = await prisma.user.findUnique({
    where: {
      id: userId,
    },
    select: {
      id: true,
      roleName: true,
    },
  });

  if (!checkUser) {
    throw new InternalServerErrorException('User not found');
  }

  if (
    checkUser.roleName !== 'superadmin' &&
    checkUser.roleName !== 'subadmin'
  ) {
    throw new UnauthorizedException('Unauthorized');
  }

  let broadcastId: string | undefined = options?.broadcastId;
  let streamId: string | undefined;
  let rtmpUrl: string | undefined;
  let streamKey: string | undefined;
  let streamUrl: string | undefined;

  if (status === 'live') {
    const broadcast = await this.createBroadcast(
      title,
      options?.privacyStatus,
    );

    const setupStream = await this.setupStream(
      broadcast.id!,
      title,
    );

    broadcastId = broadcast.id!;
    streamId = setupStream.streamId;
    rtmpUrl = setupStream.rtmpUrl;
    streamKey = setupStream.streamKey;
    streamUrl = setupStream.streamUrl;
  } else {
    // If broadcastId wasn't explicitly passed, try to extract it from URLs
    if (!broadcastId) {
      const candidate = recordedVideoUrl || stream_url;
      if (candidate) {
        const watchMatch = candidate.match(/[?&]v=([^?&/]+)/i);
        const shortMatch = candidate.match(/youtu\.be\/([^?&/]+)/i);
        const embedMatch = candidate.match(/youtube\.com\/embed\/([^?&/]+)/i);
        if (watchMatch?.[1]) {
          broadcastId = watchMatch[1];
        } else if (shortMatch?.[1]) {
          broadcastId = shortMatch[1];
        } else if (embedMatch?.[1]) {
          broadcastId = embedMatch[1];
        } else if (/^[A-Za-z0-9_-]{8,}$/.test(candidate) && !candidate.includes('/')) {
          broadcastId = candidate;
        }
      }
    }
    if (broadcastId) {
      this.ensureVideoEmbeddable(broadcastId).catch(() => undefined);
    }
  }

  const createStream = await prisma.stream.create({
    data: {
      title,
      description,
      userId,
      privacyStatus: options?.privacyStatus,
      networkPlatform: network_platform,
      status,
      scheduledDate,
      liveTiming,
      preRecordedTiming,
      recordedVideoUrl,
      duration,
      category,
      thumbnailUrl,

      // only populated for live streams
      broadcastId: broadcastId ?? null,
      streamId,
      rtmpUrl,
      streamKey,

      // use generated stream URL for live,
      // otherwise use the provided URL
      streamUrl: streamUrl || stream_url,
    },
  });

  if (status === 'live') {
    prisma.user
      .findMany({ where: { active: true }, select: { id: true } })
      .then(async (users) => {
        await this.notificationService
          .streamGoingLive(
            users.map((u) => u.id),
            title,
          )
          .catch(() => undefined);
      })
      .catch(() => undefined);
  }

  return createStream;
}

async editStream(
  userId: number,
  streamId: number,
  title?: string,
  description?: string,
  network_platform?: string,
  stream_url?: string,
  status?: 'live' | 'pre-recorded',
  scheduledDate?: Date,
  category?: string,
  thumbnailUrl?: string,
  liveTiming?: 'going_now' | 'schedule_for_later',
  preRecordedTiming?: 'available_now' | 'schedule_for_later',
  recordedVideoUrl?: string,
  duration?: string,
  privacyStatus?: 'public' | 'private' | 'unlisted'
): Promise<StreamSession> {
  const checkUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, roleName: true },
  });

  if (!checkUser) {
    throw new InternalServerErrorException('User not found');
  }

  if (
    checkUser.roleName !== 'superadmin' &&
    checkUser.roleName !== 'subadmin'
  ) {
    throw new UnauthorizedException('Unauthorized');
  }

  const existingStream = await prisma.stream.findUnique({
    where: { id: streamId },
  });

  if (!existingStream) {
    throw new InternalServerErrorException('Stream not found');
  }

  const updatedStream = await prisma.stream.update({
    where: { id: streamId },
    data: {
      ...(title !== undefined && { title }),
      ...(description !== undefined && { description }),
      ...(network_platform !== undefined && { networkPlatform: network_platform }),
      ...(status !== undefined && { status }),
      ...(scheduledDate !== undefined && { scheduledDate }),
      ...(category !== undefined && { category }),
      ...(thumbnailUrl !== undefined && { thumbnailUrl }),
      ...(liveTiming !== undefined && { liveTiming }),
      ...(preRecordedTiming !== undefined && { preRecordedTiming }),
      ...(recordedVideoUrl !== undefined && { recordedVideoUrl }),
      ...(duration !== undefined && { duration }),
      ...(privacyStatus !== undefined && { privacyStatus: privacyStatus }),

      // only update streamUrl if the stream is not live
      // (live streams use the generated URL from createBroadcast/setupStream)
      ...(stream_url !== undefined &&
        existingStream.status !== 'live' && { streamUrl: stream_url }),
    },
  });

  if (status === 'live' && existingStream.status !== 'live') {
    try {
      await prisma.streamComment.updateMany({
        where: { streamId, isDeleted: false },
        data: { isDeleted: true },
      });
      await this.invalidateCommentCaches(streamId);
    } catch (cleanErr: any) {
      this.logger.warn(`Failed to clean previous comments for stream ${streamId}: ${cleanErr?.message}`);
    }
  }

  return updatedStream;
}

  async getStream() {
    // Check if any scheduled pre-recorded streams are due to go live
    try {
      const now = new Date();
      const duePreRecordedStreams = await prisma.stream.findMany({
        where: {
          status: { in: ['pre-recorded', 'scheduled'] },
          scheduledDate: { lte: now },
        },
      });

      for (const dueStream of duePreRecordedStreams) {
        // Extract broadcastId if missing
        let broadcastId = dueStream.broadcastId;
        if (!broadcastId) {
          const candidate = dueStream.recordedVideoUrl || dueStream.streamUrl;
          if (candidate) {
            const watchMatch = candidate.match(/[?&]v=([^?&/]+)/i);
            const shortMatch = candidate.match(/youtu\.be\/([^?&/]+)/i);
            const embedMatch = candidate.match(/youtube\.com\/embed\/([^?&/]+)/i);
            if (watchMatch?.[1]) {
              broadcastId = watchMatch[1];
            } else if (shortMatch?.[1]) {
              broadcastId = shortMatch[1];
            } else if (embedMatch?.[1]) {
              broadcastId = embedMatch[1];
            } else if (/^[A-Za-z0-9_-]{8,}$/.test(candidate) && !candidate.includes('/')) {
              broadcastId = candidate;
            }
          }
        }

        await prisma.stream.update({
          where: { id: dueStream.id },
          data: {
            status: 'live',
            isActive: true,
            ...(broadcastId ? { broadcastId } : {}),
          },
        });

        if (broadcastId) {
          this.ensureVideoEmbeddable(broadcastId).catch(() => undefined);
        }

        // Send stream going live notifications
        prisma.user
          .findMany({ where: { active: true }, select: { id: true } })
          .then(async (users) => {
            await this.notificationService
              .streamGoingLive(
                users.map((u) => u.id),
                dueStream.title,
              )
              .catch(() => undefined);
          })
          .catch(() => undefined);
      }
    } catch (schedErr: any) {
      this.logger.error(`Failed to activate scheduled streams: ${schedErr?.message}`);
    }

    let get_streams = await prisma.stream.findMany();

    const latestStream = get_streams[get_streams.length - 1];
    if (latestStream && latestStream.networkPlatform === 'youtube') {
      try {
        await this.ensureValidToken();
        const activeBroadcasts = await this.youtube.liveBroadcasts.list({
          part: ['id', 'snippet', 'status'],
          broadcastStatus: 'active',
        });
        
        let activeBroadcastId: string | undefined;
        const activeBroadcast = activeBroadcasts.data.items?.[0];
        if (activeBroadcast && activeBroadcast.id) {
          this.logger.log(`Found active YouTube live broadcast: ${activeBroadcast.id}`);
          activeBroadcastId = activeBroadcast.id;
        } else {
          // Fallback to searching active video via channel search
          const channelId = this.configService.get<string>('YOUTUBE_CHANNEL_ID');
          if (channelId) {
            const searchLive = await this.youtube.search.list({
              part: ['snippet'],
              channelId: channelId,
              type: ['video'],
              eventType: 'live',
            });
            const searchItem = searchLive.data.items?.[0];
            if (searchItem && searchItem.id?.videoId) {
              this.logger.log(`Found active live video via search: ${searchItem.id.videoId}`);
              activeBroadcastId = searchItem.id.videoId;
            }
          }
        }

        if (activeBroadcastId && latestStream.broadcastId !== activeBroadcastId) {
          await prisma.stream.update({
            where: { id: latestStream.id },
            data: { 
              broadcastId: activeBroadcastId,
              status: 'live',
            },
          });
          latestStream.broadcastId = activeBroadcastId;
          latestStream.status = 'live';
        }

        // Ensure embedding via Nest YouTube client (Go is independent)
        const embedVideoId = latestStream.broadcastId || activeBroadcastId;
        if (embedVideoId) {
          await this.ensureVideoEmbeddable(embedVideoId);
        }
      } catch (error) {
        this.logger.error(`Failed to fetch active broadcast: ${error.message}`);
      }
    }

    return get_streams;
  }

  /**
   * Force-enable embedding on a YouTube video/broadcast.
   * Best-effort; never throws to the caller.
   */
  private isInvalidEmbedSettingError(error: any): boolean {
    const message = String(error?.message || '').toLowerCase();
    if (
      message.includes('embed setting was invalid') ||
      message.includes('invalidembedsetting')
    ) {
      return true;
    }

    const errors = error?.errors || error?.response?.data?.errors || [];
    return errors.some(
      (entry: any) =>
        entry?.reason === 'invalidEmbedSetting' ||
        String(entry?.message || '')
          .toLowerCase()
          .includes('embed setting was invalid'),
    );
  }

  private async ensureVideoEmbeddable(videoId: string): Promise<void> {
    try {
      const listed = await this.youtube.videos.list({
        part: ['status'],
        id: [videoId],
      });
      const existing = listed.data.items?.[0];
      if (!existing?.status) {
        return;
      }

      if (existing.status.embeddable === true) {
        return;
      }

      await this.youtube.videos.update({
        part: ['status'],
        requestBody: {
          id: videoId,
          status: {
            embeddable: true,
            privacyStatus: existing.status.privacyStatus || 'public',
            selfDeclaredMadeForKids:
              existing.status.selfDeclaredMadeForKids ?? false,
          },
        },
      });
      this.logger.log(`Enabled embedding for YouTube video ${videoId}`);
    } catch (error: any) {
      this.logger.warn(
        `Could not enable embedding for ${videoId}: ${error?.message || error}`,
      );
    }

    try {
      const broadcast = await this.youtube.liveBroadcasts.list({
        part: ['id', 'contentDetails', 'status', 'snippet'],
        id: [videoId],
      });
      const item = broadcast.data.items?.[0];
      if (!item?.id || item.contentDetails?.enableEmbed === true) {
        return;
      }

      await this.youtube.liveBroadcasts.update({
        part: ['id', 'contentDetails', 'status', 'snippet'],
        requestBody: {
          id: item.id,
          snippet: {
            title: item.snippet?.title || 'Livestream',
            scheduledStartTime:
              item.snippet?.scheduledStartTime || new Date().toISOString(),
          },
          status: {
            privacyStatus: item.status?.privacyStatus || 'public',
          },
          contentDetails: {
            ...item.contentDetails,
            enableEmbed: true,
            monitorStream: item.contentDetails?.monitorStream || {
              enableMonitorStream: true,
              broadcastStreamDelayMs: 0,
            },
          },
        },
      });
      this.logger.log(`Enabled enableEmbed on live broadcast ${videoId}`);
    } catch (error: any) {
      if (this.isInvalidEmbedSettingError(error)) {
        this.logger.warn(
          `YouTube account cannot enable embed via API for ${videoId}; stream created without embed flag`,
        );
        return;
      }
      this.logger.warn(
        `Could not update liveBroadcast enableEmbed for ${videoId}: ${error?.message || error}`,
      );
    }
  }

  /**
   * Transition to LIVE (Nest YouTube client)
   */
  async goLive(broadcastId: string): Promise<void> {
    try {
      await this.ensureValidToken();
      await this.youtube.liveBroadcasts.transition({
        id: broadcastId,
        broadcastStatus: 'live',
        part: ['id', 'status'],
      });
      this.logger.log(`Broadcast ${broadcastId} is LIVE`);

      try {
        const liveStream = await prisma.stream.findFirst({
          where: { broadcastId },
          select: { id: true },
        });
        if (liveStream?.id) {
          await prisma.streamComment.updateMany({
            where: { streamId: liveStream.id, isDeleted: false },
            data: { isDeleted: true },
          });
          await this.invalidateCommentCaches(liveStream.id);
        }
      } catch (cleanErr: any) {
        this.logger.warn(`Failed to clean previous comments for broadcast ${broadcastId}: ${cleanErr?.message}`);
      }
    } catch (error: any) {
      throw new InternalServerErrorException(
        `Failed to go live: ${error.message}`,
      );
    }
  }

  private async resolveCommentOrReply(
    commentId: number,
  ): Promise<
    | {
        type: 'comment';
        commentId: number;
        streamId: number;
        parentCommentId: number | null;
        rootCommentId: number;
      }
    | {
        type: 'reply';
        commentId: number;
        streamId: number;
        parentCommentId: number | null;
        rootCommentId: number;
      }
  > {
    const comment = await this.getCommentNodeOrThrow(commentId);

    return {
      type: comment.parentId ? 'reply' : 'comment',
      commentId: comment.id,
      streamId: comment.streamId,
      parentCommentId: comment.parentId ?? null,
      rootCommentId: comment.rootId ?? comment.id,
    };
  }

  async getCommentStreamId(commentId: number): Promise<number | null> {
    const comment = await prisma.streamComment.findUnique({
      where: { id: commentId },
      select: { streamId: true },
    });

    return comment?.streamId ?? null;
  }

  private async isStreamModerator(userId: number): Promise<boolean> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { roleName: true },
    });
    const role = String(user?.roleName ?? '').toLowerCase();
    return (
      role === Role.superadmin ||
      role === Role.subadmin ||
      role === Role.moderator
    );
  }

  private async isPinnedCommentEligibleAuthor(userId: number): Promise<boolean> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { roleName: true },
    });
    const role = String(user?.roleName ?? '').toLowerCase();
    return role === Role.superadmin || role === Role.subadmin;
  }

  private getStreamUserBanDelegate() {
    const banDelegate = (prisma as { streamUserBan?: {
      findUnique: Function;
      upsert: Function;
      deleteMany: Function;
    } }).streamUserBan;

    if (!banDelegate?.findUnique || !banDelegate?.upsert || !banDelegate?.deleteMany) {
      return null;
    }

    return banDelegate;
  }

  private async assertStreamParticipation(
    streamId: number,
    userId: number,
    options?: { bypassChatLock?: boolean },
  ) {
const stream = await prisma.stream.findUnique({
      where: { id: streamId },
      select: { id: true, lockChat: true },
    });

    if (!stream) {
      throw new NotFoundException(`Stream with ID ${streamId} not found.`);
    }

    if (stream.lockChat && !options?.bypassChatLock) {
      throw new ForbiddenException('Chat is locked for this stream');
    }

    const banDelegate = this.getStreamUserBanDelegate();
    if (!banDelegate) {
      this.logger.warn(
        'prisma.streamUserBan is unavailable; skipping stream ban check (run prisma generate)',
      );
      return;
    }

    try {
      const streamBan = await banDelegate.findUnique({
        where: {
          streamId_userId: {
            streamId,
            userId,
          },
        },
      });

      if (streamBan) {
        throw new ForbiddenException('You are banned from this stream');
      }
    } catch (error) {
      if (error instanceof ForbiddenException) {
        throw error;
      }
      this.logger.warn(
        `Stream ban check failed for stream=${streamId} user=${userId}: ${
          (error as Error)?.message || error
        }`,
      );
    }
  }

  async banUserFromStream(
    streamId: number,
    userId: number,
    bannedBy: number,
    banReason?: string,
  ) {
    const stream = await prisma.stream.findUnique({
      where: { id: streamId },
      select: { id: true, title: true },
    });

    if (!stream) {
      throw new NotFoundException(`Stream with ID ${streamId} not found.`);
    }

    const banDelegate = this.getStreamUserBanDelegate();
    if (!banDelegate) {
      throw new InternalServerErrorException(
        'Stream ban model is unavailable. Run prisma generate / migrate and restart.',
      );
    }

    await banDelegate.upsert({
      where: {
        streamId_userId: {
          streamId,
          userId,
        },
      },
      create: {
        streamId,
        userId,
        bannedBy,
        banReason: banReason || 'Banned from stream',
      },
      update: {
        bannedBy,
        banReason: banReason || 'Banned from stream',
      },
    });

    this.notificationService
      .streamChatBanned(userId, stream?.title || 'Livestream')
      .catch(() => undefined);

    return {
      streamId,
      userId,
      isBanned: true,
      banReason: banReason || 'Banned from stream',
    };
  }

  async unbanUserFromStream(streamId: number, userId: number) {
    const banDelegate = this.getStreamUserBanDelegate();
    if (!banDelegate) {
      throw new InternalServerErrorException(
        'Stream ban model is unavailable. Run prisma generate / migrate and restart.',
      );
    }

    await banDelegate.deleteMany({
      where: { streamId, userId },
    });

    return {
      streamId,
      userId,
      isBanned: false,
    };
  }

  async clearStreamBans(streamId: number) {
    const banDelegate = this.getStreamUserBanDelegate();
    if (!banDelegate) {
      this.logger.warn(
        'prisma.streamUserBan is unavailable; skipping clearStreamBans',
      );
      return;
    }

    await banDelegate.deleteMany({
      where: { streamId },
    });
  }

  async clearStreamBansForBroadcast(broadcastId: string) {
    const stream = await prisma.stream.findFirst({
      where: { broadcastId },
      select: { id: true },
    });

    if (stream?.id) {
      await this.clearStreamBans(stream.id);
    }
  }

  async commentOnStream(streamId: number, comment: string, userId: number, createdAt?: Date): Promise<any> {
    try {
      await this.assertStreamParticipation(streamId, userId, {
        bypassChatLock: await this.isStreamModerator(userId),
      });

      const createdComment = await prisma.streamComment.create({
        data: {
          streamId,
          message: comment,
          userId,
          isDeleted: false,
          depth: 0,
          ...(createdAt ? { createdAt } : {}),
        },
      });

      const stream_comment = await prisma.streamComment.update({
        where: { id: createdComment.id },
        data: {
          rootId: createdComment.id,
          ...(createdAt ? { createdAt } : {}),
        },
      });

      await this.invalidateCommentCaches(streamId);

      try {
        await this.elasticSearch.indexComment({
          id: stream_comment.id,
          streamId,
          content: comment,
          parentId: null,
          createdAt: stream_comment.createdAt,
        });
      } catch (indexError: any) {
        this.logger.warn(
          `Failed to index stream comment ${stream_comment.id}: ${indexError?.message || indexError}`,
        );
      }

      try {
        if (!(await this.hasSubmittedLiveQuizForStream(streamId, userId))) {
          await this.submitLiveQuizAnswerFromMessage(streamId, comment, userId);
        }
      } catch (quizError: any) {
        this.logger.warn(
          `Failed live quiz side-effect for stream comment ${stream_comment.id}: ${quizError?.message || quizError}`,
        );
      }

      const author = await this.getUserPublicProfile(userId);
      return this.toCommentBroadcastPayload(stream_comment, author);
    } catch(error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      ) {
        throw error;
      }
      throw new InternalServerErrorException(
        `Failed to comment on stream: ${error.message}`,
      );
    }
  }

  async deleteComment(commentId: number) {
    try {
      const targetComment = await this.getCommentNodeOrThrow(commentId);
      const subtreeIds = await this.getCommentSubtreeIds(commentId);

      await prisma.streamComment.updateMany({
        where: {
          id: { in: subtreeIds },
          isDeleted: false,
        },
        data: {
          isDeleted: true,
        },
      });

      await this.invalidateCommentCaches(targetComment.streamId);

      await Promise.all(
        subtreeIds.map((id) => this.elasticSearch.deleteComment(id)),
      );

      if (targetComment.userId) {
        this.notificationService
          .streamCommentRemoved(targetComment.userId)
          .catch(() => undefined);
      }

      return {
        commentId: targetComment.id,
        streamId: targetComment.streamId,
      };
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw new InternalServerErrorException(
        `Failed to delete comment: ${error.message}`,
      );
    }
  }

  async deleteOwnStreamComment(commentId: number, userId: number) {
    const comment = await this.getCommentNodeOrThrow(commentId);

    if (comment.userId !== userId) {
      throw new ForbiddenException('You can only delete your own comments');
    }

    const subtreeIds = await this.getCommentSubtreeIds(commentId);

    await prisma.streamComment.updateMany({
      where: {
        id: { in: subtreeIds },
        isDeleted: false,
      },
      data: { isDeleted: true },
    });

    await this.invalidateCommentCaches(comment.streamId);

    await Promise.all(
      subtreeIds.map((id) => this.elasticSearch.deleteComment(id)),
    );

    return {
      commentId: comment.id,
      streamId: comment.streamId,
    };
  }

  async deleteReply(replyId: number) {
    try {
      const deleted = await this.deleteComment(replyId);

      return {
        replyId,
        streamId: deleted.streamId,
      };
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw new InternalServerErrorException(
        `Failed to delete reply: ${error.message}`,
      );
    }
  }

  async replyToComment(commentId: number, comment: string, userId: number) {
    try {
      const parentComment = await this.getCommentNodeOrThrow(commentId);
      const rootCommentId = parentComment.rootId ?? parentComment.id;

      await this.assertStreamParticipation(parentComment.streamId, userId, {
        bypassChatLock: await this.isStreamModerator(userId),
      });

      const reply_comment = await prisma.streamComment.create({
        data: {
          streamId: parentComment.streamId,
          parentId: parentComment.id,
          rootId: rootCommentId,
          replyToUserId: parentComment.userId,
          depth: Number(parentComment.depth ?? 0) + 1,
          message: comment,
          userId,
          isDeleted: false,
        },
      });

      await this.invalidateCommentCaches(parentComment.streamId);

      try {
        await this.elasticSearch.indexComment({
          id: reply_comment.id,
          streamId: parentComment.streamId,
          content: comment,
          parentId: String(parentComment.id),
          createdAt: reply_comment.createdAt,
        });
      } catch (indexError: any) {
        this.logger.warn(
          `Failed to index reply ${reply_comment.id}: ${indexError?.message || indexError}`,
        );
      }

      try {
        if (
          !(await this.hasSubmittedLiveQuizForStream(
            parentComment.streamId,
            userId,
          ))
        ) {
          await this.submitLiveQuizAnswerFromMessage(
            parentComment.streamId,
            comment,
            userId,
          );
        }
      } catch (quizError: any) {
        this.logger.warn(
          `Failed live quiz side-effect for reply ${reply_comment.id}: ${quizError?.message || quizError}`,
        );
      }

      try {
        if (
          parentComment?.userId &&
          parentComment.userId !== userId
        ) {
          await this.notificationService.createNotification(
            parentComment.userId,
            'You got a reply to your comment!',
            comment,
          );
        }
      } catch (notifError) {
        this.logger.error(
          `Failed to send reply notification: ${notifError.message}`,
        );
      }

      try {
        if (await this.isStreamModerator(userId)) {
          const replier = await prisma.user.findUnique({
            where: { id: userId },
            select: { username: true },
          });
          const stream = await prisma.stream.findUnique({
            where: { id: parentComment.streamId },
            select: { title: true },
          });
          const otherModerators = await prisma.user.findMany({
            where: {
              roleName: { in: [Role.superadmin, Role.subadmin, Role.moderator] },
              id: { not: userId },
            },
            select: { id: true },
          });
          if (otherModerators.length) {
            await this.notificationService
              .streamAdminReply(
                otherModerators.map((m) => m.id),
                replier?.username || 'Admin',
                stream?.title || 'Livestream',
              )
              .catch(() => undefined);
          }
        }
      } catch (adminNotifError: any) {
        this.logger.error(
          `Failed to send admin reply notification: ${adminNotifError.message}`,
        );
      }

      const author = await this.getUserPublicProfile(userId);
      return this.toCommentBroadcastPayload(reply_comment, author);

    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      ) {
        throw error;
      }
      throw new InternalServerErrorException(
        `Failed to comment on stream: ${error.message}`,
      );
    }
  }

  async likeComment(commentId: number, userId: number) {
    try {
      const reference = await this.resolveCommentOrReply(commentId);
      const existing = await this.getCommentNodeOrThrow(commentId);
      const alreadyLiked = await prisma.commentLike.findUnique({
        where: {
          commentId_userId: {
            commentId,
            userId,
          },
        },
        select: { id: true },
      });

      if (alreadyLiked) {
        return {
          message: 'Comment already liked',
          data: existing,
        };
      }

      await prisma.commentLike.create({
        data: {
          commentId,
          userId,
        },
      });

      const like_comment = await prisma.streamComment.update({
        where: { id: commentId },
        data: {
          likesCount: {
            increment: 1,
          },
        },
      });

      await this.invalidateCommentCaches(reference.streamId);

      try {
        const likingUser = await prisma.user.findUnique({
          where: { id: userId },
          select: { username: true },
        });
        const likerName = likingUser?.username || 'Someone';
        if (like_comment.userId && like_comment.userId !== userId) {
          await this.notificationService
            .streamCommentLiked(like_comment.userId, likerName, like_comment.message || '')
            .catch(() => undefined);
        }

        const stream = await prisma.stream.findUnique({
          where: { id: reference.streamId },
          select: { title: true },
        });
        const moderators = await prisma.user.findMany({
          where: {
            roleName: { in: [Role.superadmin, Role.subadmin, Role.moderator] },
            id: { not: userId },
          },
          select: { id: true },
        });
        if (moderators.length) {
          await this.notificationService
            .streamCommentLikedModerator(
              moderators.map((m) => m.id),
              likerName,
              stream?.title || 'Livestream',
            )
            .catch(() => undefined);
        }
      } catch (notifError: any) {
        this.logger.error(`Failed to send like notification: ${notifError.message}`);
      }

      return {
        message: 'Comment liked successfully',
        data: like_comment,
      };
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw new InternalServerErrorException(
        `Failed to like comment: ${error.message}`,
      );
    }
  }

  async unlikeComment(commentId: number, userId: number) {
    try {
      const reference = await this.resolveCommentOrReply(commentId);
      const existing = await this.getCommentNodeOrThrow(commentId);
      const likedEntry = await prisma.commentLike.findUnique({
        where: {
          commentId_userId: {
            commentId,
            userId,
          },
        },
        select: { id: true },
      });

      if (!likedEntry) {
        return { message: 'Comment not previously liked', data: existing };
      }

      await prisma.commentLike.delete({
        where: {
          commentId_userId: {
            commentId,
            userId,
          },
        },
      });

      const unlike_comment = await prisma.streamComment.update({
        where: {
          id: commentId,
        },
        data: {
          likesCount: {
            decrement: 1,
          },
        },
      });

      await this.invalidateCommentCaches(reference.streamId);

      return { message: 'Comment unliked successfully', data: unlike_comment };
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      throw new InternalServerErrorException(
        `Failed to unlike comment: ${error.message}`,
      );
    }
  }

  async reportComment(commentId: number, creatorId: number, userId: number, reason: string) {
    try {
      await this.getCommentNodeOrThrow(commentId);

      const report_comment = await prisma.commentReport.create({
        data: {
          commentId,
          reason,
          userId,
        },
      });

      const updatedComment = await prisma.streamComment.update({
        where: {
          id: commentId,
        },
        data: {
          reportsCount: {
            increment: 1,
          },
        },
      });

      await prisma.userHistory.create({
        data: {
          userId,
          creatorId,
          title: reason,
          description: reason,
          type: 'REPORT',
          submittedBy: 'USER',
        },
      });

      try {
        const stream = await prisma.stream.findUnique({
          where: { id: updatedComment.streamId },
          select: { title: true },
        });
        const moderators = await prisma.user.findMany({
          where: {
            roleName: { in: [Role.superadmin, Role.subadmin, Role.moderator] },
          },
          select: { id: true },
        });
        if (moderators.length) {
          await this.notificationService
            .streamCommentReported(
              moderators.map((m) => m.id),
              stream?.title || 'Livestream',
            )
            .catch(() => undefined);
        }
      } catch (notifError: any) {
        this.logger.error(`Failed to send report notification: ${notifError.message}`);
      }

      try {
        await this.notificationService
          .streamCommentReportConfirmation(userId)
          .catch(() => undefined);
      } catch (confirmError: any) {
        this.logger.error(
          `Failed to send report confirmation notification: ${confirmError.message}`,
        );
      }

      return {
        ...report_comment,
        reportsCount: updatedComment.reportsCount,
      };
    } catch (error: any) {
      if (error instanceof NotFoundException || error instanceof BadRequestException) {
        throw error;
      }
      if (error?.code === 'P2002') {
        throw new BadRequestException('You have already reported this comment');
      }
      throw new InternalServerErrorException(
        `Failed to report comment: ${error.message}`,
      );
    }
  }

  private isQuizActiveNow(quiz: any, nowMs = Date.now()): boolean {
    const startMs = quiz?.quizScheduleDate
      ? new Date(quiz.quizScheduleDate).getTime()
      : NaN;
    const finishMs = quiz?.quizFinishDate
      ? new Date(quiz.quizFinishDate).getTime()
      : NaN;
    if (Number.isFinite(startMs) && Number.isFinite(finishMs)) {
      return nowMs >= startMs && nowMs < finishMs;
    }
    if (Number.isFinite(finishMs)) {
      return (
        nowMs < finishMs &&
        String(quiz?.status ?? '').toLowerCase() === 'live'
      );
    }
    return String(quiz?.status ?? '').toLowerCase() === 'live';
  }

  private buildLiveQuizMeta(quiz: any, nowMs = Date.now()) {
    const quizId = String(quiz?.id ?? quiz?._id ?? '').trim();
    const options = Array.isArray(quiz?.options) ? quiz.options : [];
    const isTypedAnswer = Boolean(quiz?.isTypedAnswer);
    const isLive = this.isQuizActiveNow(quiz, nowMs);
    const finishMs = quiz?.quizFinishDate
      ? new Date(quiz.quizFinishDate).getTime()
      : NaN;
    const isEnded = Number.isFinite(finishMs) && nowMs >= finishMs;
    const showAnswer = !isLive && isEnded && Boolean(quiz?.showAnswer);
    const rawCorrect = String(
      isTypedAnswer
        ? quiz?.typedAnswer || quiz?.answer || ''
        : quiz?.answer || '',
    ).trim();

    let correctAnswer: string | undefined;
    if (showAnswer && rawCorrect) {
      if (isTypedAnswer || !options.length) {
        correctAnswer = rawCorrect;
      } else {
        const idx = options.findIndex(
          (opt: unknown) =>
            String(opt ?? '').trim().toLowerCase() === rawCorrect.toLowerCase(),
        );
        correctAnswer =
          idx >= 0 ? `${String.fromCharCode(65 + idx)}. ${rawCorrect}` : rawCorrect;
      }
    }

    return {
      quizId,
      question: String(quiz?.question ?? '').trim(),
      isLive,
      showAnswer,
      ...(correctAnswer ? { correctAnswer } : {}),
      quizScheduleDate: quiz?.quizScheduleDate,
      quizFinishDate: quiz?.quizFinishDate,
      createdAt: quiz?.createdAt || quiz?.quizScheduleDate,
    };
  }

  private async fetchLiveQuizListSafe(): Promise<any[]> {
    try {
      const rawAll = await this.quizService.getAllLiveQuiz();
      return Array.isArray(rawAll)
        ? rawAll
        : Array.isArray(rawAll?.data)
          ? rawAll.data
          : Array.isArray(rawAll?.quizzes)
            ? rawAll.quizzes
            : [];
    } catch {
      return [];
    }
  }

  async syncLiveQuizComments(targetStreamId?: number): Promise<{
    created: any[];
    deletedIds: number[];
    streamId?: number;
  }> {
    const quizList = await this.fetchLiveQuizListSafe();
    if (!quizList.length) {
      return { created: [], deletedIds: [] };
    }

    const stream = targetStreamId
      ? await prisma.stream.findUnique({
          where: { id: targetStreamId },
          select: { id: true },
        })
      : (await prisma.stream.findFirst({
          where: { status: 'live' },
          orderBy: { id: 'desc' },
          select: { id: true },
        })) ??
        (await prisma.stream.findFirst({
          orderBy: { id: 'desc' },
          select: { id: true },
        }));

    if (!stream) {
      return { created: [], deletedIds: [] };
    }

    const streamId = stream.id;
    const nowMs = Date.now();

    const fallbackAdmin =
      (await prisma.user.findFirst({
        where: { username: { equals: 'odofin', mode: 'insensitive' } },
        select: { id: true },
      })) ??
      (await prisma.user.findFirst({
        where: { roleName: { in: ['superadmin', 'subadmin'] } },
        orderBy: { id: 'asc' },
        select: { id: true },
      }));

    if (!fallbackAdmin) {
      return { created: [], deletedIds: [], streamId };
    }

    const existingQuizComments = await prisma.streamComment.findMany({
      where: {
        streamId,
        liveQuizId: { not: null },
        parentId: null,
      },
    });
    const existingByQuizId = new Map<string, (typeof existingQuizComments)[0]>();
    for (const c of existingQuizComments) {
      if (c.liveQuizId) {
        existingByQuizId.set(c.liveQuizId, c);
      }
    }

    const createdPayloads: any[] = [];
    const deletedIds: number[] = [];
    let mutated = false;
    const seenQuizIds = new Set<string>();

    for (const quiz of quizList) {
      const quizId = String(quiz?.id ?? quiz?._id ?? '').trim();
      if (!quizId) continue;
      seenQuizIds.add(quizId);

      const shouldPost =
        quiz?.postQuizToComment !== false && quiz?.postToComments !== false;
      const startMs = quiz?.quizScheduleDate
        ? new Date(quiz.quizScheduleDate).getTime()
        : NaN;
      const finishMs = quiz?.quizFinishDate
        ? new Date(quiz.quizFinishDate).getTime()
        : NaN;
      const statusLower = String(quiz?.status ?? '').toLowerCase();
      const hasStartedOrEnded =
        (Number.isFinite(startMs) && nowMs >= startMs) ||
        (Number.isFinite(finishMs) && nowMs >= finishMs) ||
        statusLower === 'live' ||
        statusLower === 'closed';

      const existing = existingByQuizId.get(quizId);

      if (shouldPost && hasStartedOrEnded) {
        const questionText = String(quiz?.question ?? '').trim();
        if (!questionText) continue;
        const adminUserId =
          Number(quiz?.createdByUserId) > 0
            ? Number(quiz.createdByUserId)
            : fallbackAdmin.id;
        const createdAtRaw = quiz?.createdAt || quiz?.quizScheduleDate;
        const createdAtDate =
          createdAtRaw && !Number.isNaN(new Date(createdAtRaw).getTime())
            ? new Date(createdAtRaw)
            : new Date();

        if (!existing) {
          const createdRow = await prisma.streamComment.create({
            data: {
              streamId,
              userId: adminUserId,
              message: questionText,
              liveQuizId: quizId,
              isDeleted: false,
              depth: 0,
              createdAt: createdAtDate,
            },
          });
          const updatedRow = await prisma.streamComment.update({
            where: { id: createdRow.id },
            data: {
              rootId: createdRow.id,
              createdAt: createdAtDate,
            },
          });
          const author = await this.getUserPublicProfile(adminUserId);
          createdPayloads.push(
            this.toCommentBroadcastPayload(
              {
                ...updatedRow,
                liveQuizMeta: this.buildLiveQuizMeta(quiz, nowMs),
              },
              author,
            ),
          );
          mutated = true;
        } else if (existing.isDeleted || existing.message !== questionText) {
          await prisma.streamComment.update({
            where: { id: existing.id },
            data: {
              isDeleted: false,
              message: questionText,
              userId: adminUserId,
            },
          });
          mutated = true;
        }
      } else if (existing && !existing.isDeleted) {
        await prisma.streamComment.update({
          where: { id: existing.id },
          data: { isDeleted: true },
        });
        deletedIds.push(existing.id);
        mutated = true;
      }
    }

    // Soft-delete comments whose live quiz was deleted from MongoDB
    for (const existing of existingQuizComments) {
      if (
        existing.liveQuizId &&
        !seenQuizIds.has(existing.liveQuizId) &&
        !existing.isDeleted
      ) {
        await prisma.streamComment.update({
          where: { id: existing.id },
          data: { isDeleted: true },
        });
        deletedIds.push(existing.id);
        mutated = true;
      }
    }

    // Backfill participant answers from ongoing_live_quiz into StreamComment for posted quizzes
    const postedQuizIds = Array.from(seenQuizIds).filter((qid) => {
      const q = quizList.find((item) => String(item?.id ?? item?._id ?? '').trim() === qid);
      return q && q?.postQuizToComment !== false && q?.postToComments !== false;
    });

    if (postedQuizIds.length > 0) {
      const ongoingRows = await prisma.ongoingLiveQuiz.findMany({
        where: { quizIds: { hasSome: postedQuizIds } },
        select: {
          userId: true,
          questions: true,
          answers: true,
          updatedAt: true,
          createdAt: true,
        },
      });

      const quizById = new Map<string, any>();
      for (const q of quizList) {
        const qid = String(q?.id ?? q?._id ?? '').trim();
        if (qid) quizById.set(qid, q);
      }

      for (const row of ongoingRows) {
        const uid = Number(row.userId);
        if (!Number.isFinite(uid) || uid <= 0) continue;
        const answers = Array.isArray(row.answers)
          ? (row.answers as Array<Record<string, any>>)
          : [];
        for (const ans of answers) {
          const qid = String(ans?.quizId ?? '').trim();
          const selectedAnswer = String(ans?.selectedAnswer ?? '').trim();
          if (!qid || !selectedAnswer || !postedQuizIds.includes(qid)) continue;

          const quiz = quizById.get(qid);
          const options = Array.isArray(quiz?.options) ? quiz.options : [];
          const isTyped = Boolean(quiz?.isTypedAnswer);
          const optionIdx =
            !isTyped && options.length
              ? options.findIndex(
                  (opt: unknown) =>
                    String(opt ?? '').trim().toLowerCase() ===
                    selectedAnswer.toLowerCase(),
                )
              : -1;
          const formattedMessage =
            optionIdx >= 0
              ? `${String.fromCharCode(65 + optionIdx)}. ${selectedAnswer}`
              : selectedAnswer;

          const existingAnsComment = await prisma.streamComment.findFirst({
            where: {
              streamId,
              userId: uid,
              parentId: null,
              isDeleted: false,
              OR: [
                { message: { equals: formattedMessage, mode: 'insensitive' } },
                { message: { equals: selectedAnswer, mode: 'insensitive' } },
                { message: { endsWith: `. ${selectedAnswer}`, mode: 'insensitive' } },
              ],
            },
            select: { id: true },
          });
          if (existingAnsComment) continue;

          const submittedAtRaw = ans?.submittedAt ?? row.updatedAt ?? row.createdAt;
          const submittedAtDate =
            submittedAtRaw && !Number.isNaN(new Date(submittedAtRaw).getTime())
              ? new Date(submittedAtRaw)
              : new Date();

          const createdAns = await prisma.streamComment.create({
            data: {
              streamId,
              userId: uid,
              message: formattedMessage,
              isDeleted: false,
              depth: 0,
              createdAt: submittedAtDate,
            },
          });
          await prisma.streamComment.update({
            where: { id: createdAns.id },
            data: { rootId: createdAns.id, createdAt: submittedAtDate },
          });
          mutated = true;
        }
      }
    }

    if (mutated) {
      await this.invalidateCommentCaches(streamId);
    }

    return { created: createdPayloads, deletedIds, streamId };
  }

  private applyLiveQuizVisibilityAndMeta(
    comments: any[],
    quizList: any[],
  ): any[] {
    if (!comments.length) return comments;
    const nowMs = Date.now();
    const hasActiveQuiz = quizList.some((q) => this.isQuizActiveNow(q, nowMs));
    const quizById = new Map<string, any>();
    for (const q of quizList) {
      const id = String(q?.id ?? q?._id ?? '').trim();
      if (id) quizById.set(id, q);
    }

    return comments
      .filter((comment) => {
        if (!comment?.liveQuizId) return true;
        const quiz = quizById.get(String(comment.liveQuizId));
        if (!quiz) return false;
        const shouldPost =
          quiz?.postQuizToComment !== false && quiz?.postToComments !== false;
        if (!shouldPost) return false;
        if (hasActiveQuiz && !this.isQuizActiveNow(quiz, nowMs)) {
          return false;
        }
        return true;
      })
      .map((comment) => {
        if (!comment?.liveQuizId) return comment;
        const quiz = quizById.get(String(comment.liveQuizId));
        if (!quiz) return comment;
        return {
          ...comment,
          liveQuizMeta: this.buildLiveQuizMeta(quiz, nowMs),
        };
      });
  }

async getStreamCommentsandReplies(
  streamId?: number | string,
  viewerUserId?: number | null,
) {
  const requestedStreamId = Number(streamId);
  const normalizedStreamId =
    Number.isFinite(requestedStreamId) && requestedStreamId > 0
      ? requestedStreamId
      : undefined;
  const cacheKey = normalizedStreamId
    ? `stream:${normalizedStreamId}:comments`
    : 'stream:global:comments';

  await this.syncLiveQuizComments(normalizedStreamId);
  const quizList = await this.fetchLiveQuizListSafe();

  try {
    const cached = await this.redis.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached);
      const cachedComments = Array.isArray(parsed) ? parsed : [];
      const withQuizState = this.applyLiveQuizVisibilityAndMeta(
        cachedComments,
        quizList,
      );
      return this.applyViewerLikeState(withQuizState, viewerUserId);
    }
  } catch (error) {
    this.logger.warn(
      `[StreamingService] Redis comment cache read failed; falling back to database: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const targetStream = normalizedStreamId
    ? await prisma.stream.findUnique({
        where: { id: normalizedStreamId },
        select: { id: true, scheduledDate: true, createdAt: true, status: true },
      })
    : null;

  const hasActiveQuiz = quizList.some((q) => this.isQuizActiveNow(q, Date.now()));
  const streamCutoff =
    hasActiveQuiz &&
    targetStream?.status === 'live' &&
    (targetStream?.scheduledDate || targetStream?.createdAt)
      ? targetStream.scheduledDate ?? targetStream.createdAt
      : undefined;

  const rootComments = await prisma.streamComment.findMany({
    where: {
      ...(normalizedStreamId ? { streamId: normalizedStreamId } : {}),
      ...(streamCutoff
        ? {
            OR: [
              { createdAt: { gte: streamCutoff } },
              { liveQuizId: { not: null } },
            ],
          }
        : {}),
      isDeleted: false,
      parentId: null,
    },
    orderBy: [
      { isPinned: 'desc' },
      { createdAt: 'desc' },
    ],
    take: 500,
  });

  const rootIds = rootComments
    .map((comment) => Number(comment.id))
    .filter((id): id is number => Number.isFinite(id) && id > 0);

  const comments = rootIds.length
    ? await prisma.streamComment.findMany({
        where: {
          isDeleted: false,
          ...(normalizedStreamId ? { streamId: normalizedStreamId } : {}),
          OR: [
            { id: { in: rootIds } },
            { rootId: { in: rootIds } },
          ],
        },
        include: {
          stream: {
            select: {
              id: true,
              title: true,
            },
          },
        },
      })
    : [];

  const tree = this.buildCommentTree(
    comments.map((comment) => ({
      ...comment,
      parentCommentId: comment.parentId ?? null,
      rootCommentId: comment.rootId ?? comment.id,
    })),
  );

  // Prefer a pinned comment for the active stream at the front when present.
  let result = tree;
  if (normalizedStreamId) {
    const pinnedForStream = tree.find(
      (comment) => comment.streamId === normalizedStreamId && comment.isPinned,
    );
    if (pinnedForStream) {
      result = [
        pinnedForStream,
        ...tree.filter((comment) => comment.id !== pinnedForStream.id),
      ];
    }
  }

  const allUserIds = Array.from(
    new Set(
      comments
        .map((item) => item.userId)
        .filter((id): id is number => typeof id === 'number' && Number.isFinite(id)),
    ),
  );

  const users = allUserIds.length
    ? await prisma.user.findMany({
        where: { id: { in: allUserIds } },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          username: true,
          profilePicture: true,
          roleName: true,
        },
      })
    : [];

  const userMap = new Map(
    users.map((user) => [
      user.id,
      {
        displayName: this.buildDisplayName(user, user.id),
        avatarUrl: this.toHttpsAvatarUrl(
          user.profilePicture,
          this.buildDisplayName(user, user.id),
        ),
        profilePicture: user.profilePicture || undefined,
        profileImage: this.toHttpsAvatarUrl(
          user.profilePicture,
          this.buildDisplayName(user, user.id),
        ),
        username: user.username || this.buildDisplayName(user, user.id),
        firstName: user.firstName || undefined,
        lastName: user.lastName || undefined,
        roleName: user.roleName || undefined,
      },
    ]),
  );

  const enriched = result.map((comment) =>
    this.enrichCommentTree(comment, userMap),
  );

  try {
    await this.redis.set(
      cacheKey,
      JSON.stringify(enriched),
      60, // 1 minute
    );
  } catch (error) {
    this.logger.warn(
      `[StreamingService] Redis comment cache write failed; continuing with database result: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const withQuizState = this.applyLiveQuizVisibilityAndMeta(enriched, quizList);
  return this.applyViewerLikeState(withQuizState, viewerUserId);
}

async getStreamChatStatus(streamId: number) {
  const stream = await prisma.stream.findUnique({
    where: { id: streamId },
    select: { id: true, lockChat: true },
  });

  if (!stream) {
    throw new NotFoundException(`Stream with ID ${streamId} not found.`);
  }

  return {
    streamId: stream.id,
    locked: Boolean(stream.lockChat),
  };
}

private async publishLockedQuizAnswerComments(
  streamId: number,
  lockedSince?: Date,
): Promise<any[]> {
  try {
    const ongoingQuizzes = await prisma.ongoingLiveQuiz.findMany({
      where: lockedSince
        ? { OR: [{ streamId }, { streamId: null }] }
        : { streamId },
      select: {
        userId: true,
        questions: true,
        answers: true,
      },
    });

    if (!ongoingQuizzes.length) {
      return [];
    }

    const pendingSubmissions: Array<{
      quizId: string;
      userId: number;
      selectedAnswer: string;
      message: string;
      createdAt: Date;
    }> = [];

    for (const ongoing of ongoingQuizzes) {
      const userId = Number(ongoing.userId);
      if (!Number.isFinite(userId) || userId <= 0) continue;

      const questions = Array.isArray(ongoing.questions)
        ? (ongoing.questions as Array<Record<string, any>>)
        : [];
      const answers = Array.isArray(ongoing.answers)
        ? (ongoing.answers as Array<Record<string, any>>)
        : [];

      for (const ans of answers) {
        const quizId = String(ans?.quizId ?? '').trim();
        const selectedAnswer = String(ans?.selectedAnswer ?? '').trim();
        if (!quizId || !selectedAnswer) continue;

        const submittedAt = ans?.submittedAt ? new Date(ans.submittedAt) : null;
        const hasValidSubmittedAt =
          submittedAt !== null && !Number.isNaN(submittedAt.getTime());

        if (lockedSince && hasValidSubmittedAt && submittedAt < lockedSince) {
          continue;
        }

        const question = questions.find((q) => String(q?.quizId ?? '').trim() === quizId);
        const options = Array.isArray(question?.options) ? question.options : [];
        const optionIndex = options.findIndex(
          (opt: unknown) =>
            String(opt ?? '').trim().toLowerCase() === selectedAnswer.toLowerCase(),
        );
        const message =
          optionIndex >= 0
            ? `${String.fromCharCode(65 + optionIndex)}. ${selectedAnswer}`
            : selectedAnswer;

        pendingSubmissions.push({
          quizId,
          userId,
          selectedAnswer,
          message,
          createdAt: hasValidSubmittedAt ? submittedAt : new Date(),
        });
      }
    }

    if (!pendingSubmissions.length) {
      return [];
    }

    pendingSubmissions.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );

    // Scope to the particular live quiz most recently answered during this lock window.
    const latestQuizId = pendingSubmissions[pendingSubmissions.length - 1]?.quizId;
    const scopedSubmissions = latestQuizId
      ? pendingSubmissions.filter((item) => item.quizId === latestQuizId)
      : pendingSubmissions;

    // Deduplicate by user to ensure each participant only ever has one answer comment
    const uniqueUserSubmissions = new Map<number, (typeof pendingSubmissions)[0]>();
    for (const item of scopedSubmissions) {
      uniqueUserSubmissions.set(item.userId, item);
    }

    const createdPayloads: any[] = [];
    const authorCache = new Map<number, any>();

    for (const item of uniqueUserSubmissions.values()) {
      const existing = await prisma.streamComment.findFirst({
        where: {
          streamId,
          userId: item.userId,
          parentId: null,
          isDeleted: false,
          OR: [
            { message: { equals: item.message, mode: 'insensitive' } },
            { message: { equals: item.selectedAnswer, mode: 'insensitive' } },
            { message: { endsWith: `. ${item.selectedAnswer}`, mode: 'insensitive' } },
            { message: { contains: item.selectedAnswer, mode: 'insensitive' } },
          ],
        },
        select: { id: true },
      });

      if (existing) {
        continue;
      }

      const createdComment = await prisma.streamComment.create({
        data: {
          streamId,
          message: item.message,
          userId: item.userId,
          isDeleted: false,
          depth: 0,
          createdAt: item.createdAt,
        },
      });

      const streamComment = await prisma.streamComment.update({
        where: { id: createdComment.id },
        data: {
          rootId: createdComment.id,
          createdAt: item.createdAt,
        },
      });

      try {
        await this.elasticSearch.indexComment({
          id: streamComment.id,
          streamId,
          content: item.message,
          parentId: null,
          createdAt: streamComment.createdAt,
        });
      } catch (indexError: any) {
        this.logger.warn(
          `Failed to index unlocked quiz comment ${streamComment.id}: ${indexError?.message || indexError}`,
        );
      }

      let author = authorCache.get(item.userId);
      if (!author) {
        author = await this.getUserPublicProfile(item.userId);
        authorCache.set(item.userId, author);
      }

      createdPayloads.push(this.toCommentBroadcastPayload(streamComment, author));
    }

    return createdPayloads;
  } catch (error: any) {
    this.logger.warn(
      `Failed to publish locked quiz answer comments for stream ${streamId}: ${error?.message || error}`,
    );
    return [];
  }
}

async setStreamChatLock(streamId: number, locked: boolean, adminId: number) {
  try {
    const stream = await prisma.stream.findUnique({
      where: { id: streamId },
      select: { id: true, title: true },
    });

    if (!stream) {
      throw new NotFoundException(`Stream with ID ${streamId} not found.`);
    }

    const lastLockLog = !locked
      ? await prisma.streamChatLockLog.findFirst({
          where: { streamId, action: 'lock' },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        })
      : null;

    const updated = await prisma.stream.update({
      where: { id: streamId },
      data: { lockChat: locked },
      select: { id: true, lockChat: true },
    });

    await prisma.streamChatLockLog.create({
      data: {
        streamId,
        adminId,
        action: locked ? 'lock' : 'unlock',
      },
    });

    const unlockedComments = !locked
      ? await this.publishLockedQuizAnswerComments(streamId, lastLockLog?.createdAt)
      : [];

    await this.invalidateCommentCaches(streamId);

    const timestamp = new Date().toISOString();

    this.logger.log(
      `Stream chat ${locked ? 'locked' : 'unlocked'} by admin ${adminId} for stream ${streamId} at ${timestamp}`,
    );

    try {
      const users = await prisma.user.findMany({
        where: { active: true },
        select: { id: true },
      });
      if (users.length) {
        await this.notificationService
          .streamChatLockToggle(
            users.map((u) => u.id),
            stream?.title || 'Livestream',
            locked,
          )
          .catch(() => undefined);
      }
    } catch (notifError: any) {
      this.logger.error(`Failed to send chat lock notification: ${notifError.message}`);
    }

    return {
      streamId: updated.id,
      locked: Boolean(updated.lockChat),
      action: locked ? 'lock' : 'unlock',
      adminId,
      timestamp,
      unlockedComments,
    };
  } catch (error) {
    if (
      error instanceof NotFoundException ||
      error instanceof ForbiddenException
    ) {
      throw error;
    }
    throw new InternalServerErrorException(
      `Failed to ${locked ? 'lock' : 'unlock'} chat: ${error.message}`,
    );
  }
}

async lockandUnlockChat(streamId: number, lock: boolean, adminId?: number) {
  if (!adminId) {
    return this.setStreamChatLock(streamId, lock, 0);
  }
  return this.setStreamChatLock(streamId, lock, adminId);
}

async pinComment(commentId: number) {
  try {
    const target = await prisma.streamComment.findUnique({
      where: { id: commentId },
      select: { id: true, streamId: true, isDeleted: true, userId: true },
    });

    if (!target || target.isDeleted) {
      throw new NotFoundException(`Comment with ID ${commentId} not found.`);
    }

    const isEligiblePinnedAuthor = await this.isPinnedCommentEligibleAuthor(
      target.userId,
    );
    if (!isEligiblePinnedAuthor) {
      throw new ForbiddenException(
        'Only superadmin or subadmin comments can be pinned.',
      );
    }

    await prisma.$transaction([
      prisma.streamComment.updateMany({
        where: {
          streamId: target.streamId,
          isPinned: true,
        },
        data: {
          isPinned: false,
        },
      }),
      prisma.streamComment.update({
        where: { id: commentId },
        data: {
          isPinned: true,
        },
      }),
    ]);

    await this.redis.del(`stream:${target.streamId}:comments`);
    await this.redis.del('stream:global:comments');

    return prisma.streamComment.findUnique({
      where: { id: commentId },
    });
  } catch (error) {
    if (
      error instanceof NotFoundException ||
      error instanceof ForbiddenException
    ) {
      throw error;
    }
    throw new InternalServerErrorException(
      `Failed to pin comment: ${error.message}`,
    );
  }
}

async unpinComment(commentId: number) {
  try {
    const target = await prisma.streamComment.findUnique({
      where: { id: commentId },
      select: { id: true, streamId: true, isDeleted: true },
    });
    if (!target || target.isDeleted) {
      throw new NotFoundException(`Comment with ID ${commentId} not found.`);
    }

    const updated = await prisma.streamComment.update({
      where: { id: commentId },
      data: {
        isPinned: false,
      },
    });

    await this.redis.del(`stream:${target.streamId}:comments`);
    await this.redis.del('stream:global:comments');

    return updated;
  } catch (error) {
    if (error instanceof NotFoundException) {
      throw error;
    }
    throw new InternalServerErrorException(
      `Failed to unpin comment: ${error.message}`,
    );
  }
}

  async searchStreamChatComments(
    streamId: number,
    query: string,
    page = 1,
    limit = 20,
  ) {
    const keyword = String(query ?? '').trim();
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimit = Number.isFinite(limit)
      ? Math.min(Math.max(Math.floor(limit), 1), 100)
      : 20;

    if (!keyword) {
      return {
        items: [],
        page: safePage,
        limit: safeLimit,
        total: 0,
        hasNext: false,
      };
    }

    const where = {
      streamId,
      isDeleted: false,
      message: {
        contains: keyword,
        mode: 'insensitive' as const,
      },
    };

    const [total, comments] = await Promise.all([
      prisma.streamComment.count({ where }),
      prisma.streamComment.findMany({
        where,
        orderBy: {
          createdAt: 'desc',
        },
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
        select: {
          id: true,
          message: true,
          userId: true,
          createdAt: true,
          likesCount: true,
        },
      }),
    ]);

    const userIds = Array.from(
      new Set(
        comments
          .map((comment) => comment.userId)
          .filter((id): id is number => typeof id === 'number' && Number.isFinite(id)),
      ),
    );

    const users = userIds.length
      ? await prisma.user.findMany({
          where: {
            id: {
              in: userIds,
            },
          },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            username: true,
            profilePicture: true,
          },
        })
      : [];

    const usersById = new Map(
      users.map((user) => [
        user.id,
        {
          displayName: this.buildDisplayName(user, user.id),
          avatarUrl: this.toHttpsAvatarUrl(
            user.profilePicture,
            this.buildDisplayName(user, user.id),
          ),
        },
      ]),
    );

    const items = comments.map((comment) => {
      const profile = usersById.get(comment.userId) || {
        displayName: `User${comment.userId}`,
        avatarUrl: this.toHttpsAvatarUrl(null, `User${comment.userId}`),
      };

      return {
        id: comment.id,
        message: comment.message,
        displayName: profile.displayName,
        avatarUrl: profile.avatarUrl,
        createdAt: comment.createdAt.toISOString(),
        timestamp: comment.createdAt.toISOString(),
        likesCount: Number(comment.likesCount ?? 0),
      };
    });

    return {
      items,
      page: safePage,
      limit: safeLimit,
      total,
      hasNext: safePage * safeLimit < total,
    };
  }

async isWinner(commentId: number, winAmount: number) {
  try {
    let pin_comment = await prisma.streamComment.update({
      where: { id: commentId },
      data: {
        isWinner: true,
        winAmount: winAmount
      },
    });

    this.notificationService
      .streamWinnerTagged(pin_comment.userId)
      .catch(() => undefined);

    return pin_comment;
  } catch (error) {
    throw new InternalServerErrorException(
      `Failed to pin comment: ${error.message}`,
    );
  }
}


  /**
   * End stream (Nest YouTube client)
   */
  async endStream(broadcastId: string): Promise<void> {
    try {
      await this.ensureValidToken();
      await this.youtube.liveBroadcasts.transition({
        id: broadcastId,
        broadcastStatus: 'complete',
        part: ['id', 'status'],
      });
      await this.clearStreamBansForBroadcast(broadcastId);
      this.logger.log(`Broadcast ${broadcastId} completed`);
    } catch (error: any) {
      throw new InternalServerErrorException(
        `Failed to end stream: ${error.message}`,
      );
    }
  }

  async getVideoViews(videoId: string): Promise<any> {
    try {
      let youtubeClient = this.youtube;
      try {
        await this.ensureValidToken();
      } catch (authErr: any) {
        const apiKey = process.env.YOUTUBE_API_KEY?.trim();
        if (apiKey) {
          this.logger.warn(
            `YouTube OAuth unavailable (${authErr?.message}); falling back to YOUTUBE_API_KEY for video-stats.`,
          );
          youtubeClient = google.youtube({ version: 'v3', auth: apiKey });
        } else {
          throw authErr;
        }
      }

      const response = await youtubeClient.videos.list({
        id: [videoId],
        part: ['statistics', 'snippet', 'liveStreamingDetails', 'status'],
      });

      const videoItem = response.data.items?.[0];

      if (!videoItem) {
        throw new HttpException('Video not found', HttpStatus.NOT_FOUND);
      }

      return videoItem;
    } catch (error: any) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        error.message || 'Failed to fetch YouTube data',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async getYoutubeViewerCountForStream(streamId: number): Promise<number | null> {
    try {
      const stream = await prisma.stream.findUnique({
        where: { id: streamId },
        select: {
          id: true,
          broadcastId: true,
          networkPlatform: true,
        },
      });

      if (!stream?.broadcastId) {
        return null;
      }

      const network = String(stream.networkPlatform ?? '').toLowerCase();
      if (network && network !== 'youtube') {
        return null;
      }

      const videoData = await this.getVideoViews(stream.broadcastId);
      const concurrentViewers = Number.parseInt(
        videoData?.liveStreamingDetails?.concurrentViewers || '',
        10,
      );
      if (Number.isFinite(concurrentViewers)) {
        return concurrentViewers;
      }

      const viewCount = Number.parseInt(
        videoData?.statistics?.viewCount || '',
        10,
      );
      if (Number.isFinite(viewCount)) {
        return viewCount;
      }

      return 0;
    } catch (error: any) {
      this.logger.warn(
        `Failed to fetch YouTube viewer count for stream ${streamId}: ${error?.message || error}`,
      );
      return null;
    }
  }

  async getUserChatFeed(streamId: number, viewerUserId?: number | null) {
    const stream = await prisma.stream.findUnique({
      where: { id: streamId },
      select: { id: true, lockChat: true },
    });

    if (!stream) {
      throw new NotFoundException(`Stream with ID ${streamId} not found.`);
    }

    const comments = await this.getStreamCommentsandReplies(streamId, viewerUserId);

    return {
      streamId,
      locked: stream.lockChat,
      comments,
      realtime: {
        transport: 'websocket',
        scope: 'stream',
        events: [
          'streamMessage',
          'replyMessage',
          'likeComment',
          'unlikeComment',
          'deleteComment',
          'chatLockChanged',
          'streamViewerCount',
        ],
        viewerCount: {
          room: `stream-${streamId}`,
          joinEvent: 'joinStream',
          leaveEvent: 'leaveStream',
        },
      },
    };
  }

  async buildStreamSharePayload(streamId: number) {
    const stream = await prisma.stream.findUnique({
      where: { id: streamId },
      select: {
        id: true,
        title: true,
        broadcastId: true,
        streamUrl: true,
        networkPlatform: true,
      },
    });

    if (!stream) {
      throw new NotFoundException(`Stream with ID ${streamId} not found.`);
    }

    const clientOrigin = this.resolveClientAppOrigin();
    const youtubeWatchUrl =
      stream.broadcastId && stream.networkPlatform === 'youtube'
        ? `https://www.youtube.com/watch?v=${stream.broadcastId}`
        : null;
    const shareUrl =
      youtubeWatchUrl || stream.streamUrl || `${clientOrigin}/dashboard`;

    return {
      streamId: stream.id,
      title: stream.title,
      shareUrl,
      watchUrl: youtubeWatchUrl || stream.streamUrl || null,
      appUrl: `${clientOrigin}/dashboard`,
    };
  }

  private resolveClientAppOrigin(): string {
    const configured =
      this.configService.get<string>('CLIENT_FRONTEND_URL') ||
      this.configService.get<string>('FRONTEND_URL') ||
      'https://superfan-client.vercel.app';

    const trimmed = configured.trim().replace(/\/$/, '');
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed;
    }

    return `https://${trimmed}`;
  }

  getFrontendBaseUrl(): string {
    return this.resolveClientAppOrigin();
  }
}
