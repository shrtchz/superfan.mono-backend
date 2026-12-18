import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Public, Roles } from '../common/decorators';
import { ApiRoutes } from '../common/enums/routes.enum';
import { Role } from '../common/enums/role.enum';
import { JwtGuard } from '../common/guards';
import { RoleGuard } from '../common/guards/roles.guard';
import { failureResponse, successResponse } from '../common/interceptors/response.interceptor';

import {
  CreateLiveQuizDto,
  CreateQuizCategoryDto,
  CreateQuizDto,
  GetQuizWithPreferencesDto,
  RecordAnswerDto,
  SubmitLiveAnswerDto,
  SubmitQuizDto,
  startRandomQuiz,
  UpdateLiveAnswerDto,
  UpdateLiveQuizDto,
} from './quiz.dto';
import { QuizService } from './quiz.service';

@UseGuards(JwtGuard)
@Controller(ApiRoutes.QUIZ)
export class QuizController {
  constructor(
    private readonly quizService: QuizService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private isAdmin(req: any): boolean {
    return (
      req.user?.roleName === Role.superadmin ||
      req.user?.roleName === Role.subadmin ||
      req.user?.roleName === Role.moderator
    );
  }

  private assertOwnerOrAdmin(req: any, targetUserId: number | string): void {
    if (
      targetUserId !== undefined &&
      targetUserId !== null &&
      targetUserId !== '' &&
      !this.isAdmin(req) &&
      Number(req.user?.id) !== Number(targetUserId)
    ) {
      throw new ForbiddenException('You can only access your own quiz data');
    }
  }

  @Get('/points-conversion-rate')
  getPointsConversionRate(@Query('category') category?: 'quiz' | 'ads') {
    return this.quizService.getPointsConversionRate(category);
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Post('/create')
  createQuiz(@Body() quizData: CreateQuizDto) {
    try {
      return this.quizService.createQuiz(quizData);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to create quiz');
    }
  }

  @Public()
  @Post('live-quiz/notify-changed')
  @HttpCode(HttpStatus.OK)
  notifyLiveQuizChanged(
    @Body() body: { action?: 'created' | 'updated' | 'deleted'; id?: string },
  ) {
    const action =
      body?.action === 'created' ||
      body?.action === 'updated' ||
      body?.action === 'deleted'
        ? body.action
        : 'updated';
    this.eventEmitter.emit('liveQuiz.changed', {
      action,
      id: body?.id ? String(body.id) : undefined,
    });
    return { success: true };
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Post('/create-live-quiz')
  createLiveQuiz(@Body() liveQuizData: CreateLiveQuizDto) {
    try {
      return this.quizService.createLiveQuiz(liveQuizData);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to create live quiz');
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Post('live')
  createLiveQuizSpec(@Body() liveQuizData: CreateLiveQuizDto) {
    try {
      return this.quizService.createLiveQuiz(liveQuizData);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to create live quiz');
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Patch('live/:id')
  async updateLiveQuizSpec(
    @Param('id') id: string,
    @Body() updateData: UpdateLiveQuizDto,
  ) {
    try {
      return await this.quizService.updateLiveQuiz(updateData, id);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw failureResponse(error.message || 'Failed to update live quiz');
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Delete('live/:id')
  async deleteLiveQuizSpec(@Param('id') id: string) {
    try {
      return await this.quizService.deleteLiveQuiz(id);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw failureResponse(error.message || 'Failed to delete live quiz');
    }
  }

  @Post('/submit-quiz')
  async submitQuiz(@Req() req: any, @Body() body: SubmitQuizDto) {
    const {
      userId,
      rewardType,
      quizTimeSeconds,
      quizTime,
      responses,
    } = body;

    this.assertOwnerOrAdmin(req, userId);
    const effectiveUserId = this.isAdmin(req) && userId ? userId : req.user.id;

    const effectiveQuizTimeSeconds =
      typeof quizTimeSeconds === 'number' && Number.isFinite(quizTimeSeconds)
        ? quizTimeSeconds
        : this.quizService.parseQuizTimeToSeconds(quizTime);

    if (effectiveQuizTimeSeconds < 1) {
      throw new BadRequestException(
        'quizTimeSeconds must be provided and at least 1 second',
      );
    }

    return this.quizService.submitQuiz(
      effectiveUserId,
      rewardType,
      effectiveQuizTimeSeconds,
      0,
      responses,
    );
  }

  @Post('submit/:userId')
  async submitLiveQuiz(
    @Req() req: any,
    @Param('userId') userId: string,
  ) {
    this.assertOwnerOrAdmin(req, userId);
    const effectiveUserId = this.isAdmin(req) ? userId : String(req.user.id);
    const data =
      await this.quizService.submitLiveQuiz(
        effectiveUserId,
      );

    return {
      data,
      message: 'Live quiz submitted successfully',
    };
  }

  @Post('quit')
  async quitQuiz(
    @Req() req: any,
    @Query('userId') userId: number,
    @Query('rewardType') rewardType: string,
    @Query('quizTime') quizTime: string,
  ) {
    this.assertOwnerOrAdmin(req, userId);
    const effectiveUserId = this.isAdmin(req) && userId ? userId : req.user.id;
    const data =
      await this.quizService.quitQuiz(
        effectiveUserId,
        rewardType,
        quizTime,
      );

    return {
      data,
      message: 'Live quiz submitted successfully',
    };
  }

  @Get('quick-start')
  async getQuizWithPreferences(@Query() dto: GetQuizWithPreferencesDto, @Req() req: any) {
    try {
      return await this.quizService.getQuizWithPreferences(dto, req.user.id);
    } catch (error) {
      console.error('CRITICAL Error fetching quiz with preferences:', error);
      if (error.response) {
        console.error('CRITICAL Axios Response Data:', error.response.data);
      }
      throw failureResponse(
        error || 'Failed to get quiz with preferences',
      );
    }
  }

  /**
   * Start a quick-start session with a quiz pack already loaded from Go.
   * Body: { quizzes, totalEarning?, totalTime?, languagePreference?, ... , isRandom? }
   */
  @Post('start-quick-session')
  async startQuickSession(
    @Body()
    body: {
      quizzes?: any[];
      totalEarning?: number;
      totalTime?: number;
      languagePreference?: string;
      subjectPreference?: string;
      testLevel?: string;
      isRandom?: boolean | string;
      replaceExisting?: boolean | string;
      [key: string]: any;
    },
    @Req() req: any,
  ) {
    try {
      const isRandom =
        body.isRandom === true ||
        body.isRandom === 'true' ||
        body.isRandom === '1';
      const replaceExisting =
        body.replaceExisting === true ||
        body.replaceExisting === 'true' ||
        body.replaceExisting === '1';
      const { isRandom: _ignored, replaceExisting: _replaceIgnored, ...pack } =
        body;
      return await this.quizService.startQuickQuizSession(
        req.user.id,
        pack,
        isRandom,
        replaceExisting,
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw failureResponse(
        error || 'Failed to start quick quiz session',
      );
    }
  }


    @Post('start-test')
    @HttpCode(HttpStatus.OK)
  async getQuizStarted(@Query() dto: startRandomQuiz) {
    try {
      return await this.quizService.startRandomQuiz(dto);
    } catch (error) {
      console.log('Error fetching quiz with preferences:', error);
      throw failureResponse(
        error || 'Failed to get quiz with preferences',
      );
    }
  }

  @Get('subject-statistics')
  async getSubjectStatistics(@Req() req: any) {
    const userId = req.user?.id;
    return await this.quizService.getUserSubjectStatistics(userId);
  }

  @Get('gq-leaderboard')
  async getGeneralQuizLeaderboard(
      @Query('filter')
  filter: 'all' | 'today' | 'weekly' | 'monthly' = 'all',
      @Query('view') view?: string,
      @Query('timeRange') timeRange?: string,
      @Query('userId') userId?: string,
  ) {
    try {
      return await this.quizService.getQuizleaderboard(filter, {
        view,
        timeRange,
        userId,
      });
    } catch (error) {
      console.log('Error fetching general quiz leaderboard:', error);
      throw failureResponse(
        error || 'Failed to get general quiz leaderboard',
      );
    }
  }

  @Get('lq-leaderboard/stream')
  streamLiveQuizLeaderboard(
    @Req() req: Request,
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const sendEvent = (payload: Record<string, unknown>) => {
      if (res.writableEnded) return;
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        // Ignore when client disconnected.
      }
    };

    const listener = (event: { action: string }) => {
      sendEvent({
        action: event.action,
        timestamp: new Date().toISOString(),
      });
    };

    this.eventEmitter.on('liveQuiz.changed', listener);
    sendEvent({ action: 'connected', timestamp: new Date().toISOString() });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': heartbeat\n\n');
      }
    }, 20000);

    const cleanup = () => {
      clearInterval(heartbeat);
      this.eventEmitter.off('liveQuiz.changed', listener);
    };

    req.on('close', cleanup);
    req.on('end', cleanup);
  }

  @Get('lq-leaderboard')
  async getLiveQuizLeaderboard() {
    try {
      return await this.quizService.getLiveQuizLeaderboard();
    } catch (error) {
      console.log('Error fetching live quiz leaderboard:', error);
      throw failureResponse(
        error || 'Failed to get live quiz leaderboard',
      );
    }
  }

      @Get('ongoing-live-quiz')
  async getAllOngoingLiveQuiz() {
    try {
      return await this.quizService.fetchAllLiveQuiz();
    } catch (error) {
      console.log('Error fetching ongoing live quiz leaderboard:', error);
      throw failureResponse(
        error || 'Failed to get ongoing live quiz leaderboard',
      );
    }
  }

@Get('/get-ongoing-quiz/:id')
async getOngoingQuiz(@Req() req: any, @Param('id', ParseIntPipe) id: number) {
  this.assertOwnerOrAdmin(req, id);
  const effectiveUserId = this.isAdmin(req) ? id : req.user.id;
  try {
    const result = await this.quizService.fetchOngoingQuiz(effectiveUserId);

    if (!result) {
      throw new HttpException(
        { message: 'No ongoing quiz found.' },
        HttpStatus.NOT_FOUND,
      );
    }

    if ('expired' in result && result.expired) {
      throw new HttpException(
        { expired: true, message: result.message },
        HttpStatus.GONE,
      );
    }

    return successResponse('Ongoing quiz fetched successfully', result);
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw failureResponse(error.message || 'Failed to get ongoing quiz');
  }
}

@Get('completed-quiz')
async getCompletedQuiz() {
  try {
    const result = await this.quizService.getAllCompletedQuiz();
    return successResponse('Completed quiz fetched successfully', result);
  } catch(error) {
    throw failureResponse(error.message || 'Failed to get completed quiz.')
  }
}

  @Get(':streamId/:userId/submitted')
  async hasSubmittedLiveQuizForStream(
    @Req() req: any,
    @Query('streamId') streamId: number,
    @Query('userId') userId: number,
  ) {
    this.assertOwnerOrAdmin(req, userId);
    const effectiveUserId = this.isAdmin(req) && userId ? userId : req.user.id;
    return this.quizService.hasSubmittedLiveQuizForStream(streamId, effectiveUserId);
  }


@Get('/get-quiz-result/:userId')
async getQuizResult(
  @Req() req: any,
  @Param('userId', ParseIntPipe) userId: number,
) {
  this.assertOwnerOrAdmin(req, userId);
  const effectiveUserId = this.isAdmin(req) ? userId : req.user.id;
  try {
    const result = await this.quizService.getQuizResult(effectiveUserId);

    if (!result) {
      throw new HttpException(
        { message: 'No quiz result found.' },
        HttpStatus.NOT_FOUND,
      );
    }

    return successResponse('Quiz result fetched successfully', result);
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw failureResponse(error || 'Failed to get quiz result');
  }
}

@Get('/get-ongoing-live-quiz/:id')
async getOngoingLiveQuiz(@Req() req: any, @Param('id', ParseIntPipe) id: number) {
  this.assertOwnerOrAdmin(req, id);
  const effectiveUserId = this.isAdmin(req) ? id : req.user.id;
  try {
    const result = await this.quizService.fetchOngoingLiveQuiz(effectiveUserId);

    if (!result) {
      throw new HttpException(
        { message: 'No ongoing live quiz found.' },
        HttpStatus.NOT_FOUND,
      );
    }

    return successResponse('Ongoing live quiz fetched successfully', result);
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw failureResponse(error.message || 'Failed to get ongoing live quiz');
  }
}

  @Get('/get-completed/:streamId')
  getCompletedLiveQuizWithStreamId(@Param('streamId') streamId: number) {
    try {
      return this.quizService.getCompletedLiveQuizWithStreamId(streamId);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to get live quiz');
    }
  }

  @Get('/get-live-quiz/:id')
  getLiveQuiz(@Param('id') id: string) {
    try {
      return this.quizService.getLiveQuiz(id);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to get live quiz');
    }
  }


  @Get('/get-random-live-quiz/:id/:streamId')
  getRandomLiveQuiz(@Param('id', ParseIntPipe) id: number, @Param('streamId', ParseIntPipe) streamId: number, @Req() req: any) {
    try {
      return this.quizService.getRandomLiveQuiz(id, streamId, req.user.id);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to get live quiz');
    }
  }

  /**
   * Start a live quiz session with questions already loaded from Go.
   * Body: { streamId: number, questions: GoLiveQuiz[] }
   */
  @Post('/start-live-session')
  startLiveSession(
    @Body()
    body: {
      streamId: number;
      questions: any[];
    },
    @Req() req: any,
  ) {
    try {
      return this.quizService.startLiveQuizSession(
        req.user.id,
        Number(body.streamId),
        body.questions || [],
      );
    } catch (error) {
      throw failureResponse(error.message || 'Failed to start live quiz session');
    }
  }

    @Put('live-quiz-answer')
  async updateAnswer(
    @Req() req: any,
    @Body() dto: UpdateLiveAnswerDto,
  ) {
    const data =
      await this.quizService.updateLiveQuizAnswer(
        dto,
        req.user.id,
      );

    return {
      data,
    };
  }

  /**
   * GET /api/v1/quiz/live-answer/:quizId?userId=:userId
   *
   * Returns the user's previously submitted answer for a live quiz question.
   * The answer is read from Nest's Postgres ongoingLiveQuiz table — NOT from
   * the Go service, which only returns empty strings for this field.
   *
   * Authentication: public (supports both auth header and ?userId query param
   * so the frontend can call it without a Clerk session on the streaming page).
   */
  @Get('live-answer/:quizId')
  async getLiveQuizAnswer(
    @Req() req: any,
    @Param('quizId') quizId: string,
    @Query('userId') queryUserId?: string,
  ) {
    if (queryUserId) {
      this.assertOwnerOrAdmin(req, queryUserId);
    }
    const userId = this.isAdmin(req) ? (queryUserId ?? req.user?.id) : req.user?.id;
    if (!userId) {
      throw new BadRequestException('userId is required');
    }
    const data = await this.quizService.getLiveQuizAnswerFromDb(
      String(userId),
      quizId,
    );
    return {
      success: true,
      message: 'success',
      data,
      timestamp: new Date().toISOString(),
    };
  }

  @Post('live/:id/answer')
  async submitLiveAnswerByQuizId(
    @Req() req: any,
    @Param('id') quizId: string,
    @Body() dto: SubmitLiveAnswerDto,
  ) {
    if (dto.userId) {
      this.assertOwnerOrAdmin(req, dto.userId);
    }
    const effectiveUserId = this.isAdmin(req) ? (dto.userId ?? req.user?.id) : req.user?.id;
    if (!effectiveUserId) {
      throw new BadRequestException('userId is required');
    }

    const data = await this.quizService.submitLiveAnswerByQuizId(
      effectiveUserId,
      quizId,
      dto.selectedAnswer,
    );

    return {
      data,
      message: 'Live quiz answer submitted',
    };
  }

  @Get('/get-quiz-answer/:id')
  async getQuizAnswer(@Req() req: any, @Param('id') id: string) {
    try {
      const authHeader =
        typeof req?.headers?.authorization === 'string'
          ? req.headers.authorization
          : undefined;
      return await this.quizService.getQuizAnswer(id, authHeader);
    } catch (error) {
      throw failureResponse(error || 'Failed to get quiz answer');
    }
  }

    @Patch('ongoing/answer')
  @HttpCode(HttpStatus.OK)
  async recordAnswer(@Req() req, @Body() dto: RecordAnswerDto) {
    return this.quizService.recordAnswer(req.user.id, dto);
  }

  // Get current answers in submit_format shape
  @Get('ongoing/answers')
  async getOngoingQuizAnswers(@Req() req) {
    return this.quizService.getOngoingQuizAnswers(req.user.id);
  }

  @Get('/getall-categories')
  getAllCategories() {
    try {
      return this.quizService.getAllCategory();
    } catch (error) {
      throw failureResponse(error.message || 'Failed to get all categories');
    }
  }

  @Get('/getall-live-quiz')
  getAllLiveQuiz() {
    try {
      return this.quizService.getAllLiveQuiz();
    } catch (error) {
      throw failureResponse(error.message || 'Failed to get all live quizzes');
    }
  }

  @Get('/live-quiz-comment-threads')
  getLiveQuizCommentThreads() {
    try {
      return this.quizService.getLiveQuizCommentThreads();
    } catch (error) {
      throw failureResponse(
        error.message || 'Failed to get live quiz comment threads',
      );
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Patch('/update/:id')
  async updateLiveQuiz(@Param('id') id: string, @Body() updateData: any) {
    try {
      return await this.quizService.updateLiveQuiz(updateData, id);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw failureResponse(error.message || 'Failed to update live quiz');
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Delete('/delete-live-quiz/:id')
  async deleteLiveQuiz(@Param('id') id: string) {
    try {
      return await this.quizService.deleteLiveQuiz(id);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw failureResponse(error.message || 'Failed to delete live quiz');
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Post('/create-category')
  createQuizCategory(@Body() quizcategory: CreateQuizCategoryDto) {
    try {
      return this.quizService.createQuizCategory(quizcategory);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to create quiz category');
    }
  }

  @Get('/get/:id')
  getQuiz(@Param('id') id: string) {
    try {
      return this.quizService.getQuiz(id);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to get quiz');
    }
  }

  @Get('/get-submissions/:id')
  getQuizSubmissionbyUserId(@Req() req: any, @Param('id') id: string) {
    this.assertOwnerOrAdmin(req, id);
    const effectiveUserId = this.isAdmin(req) ? id : String(req.user.id);
    try {
      return this.quizService.getQuizSubmissionByUserId(effectiveUserId);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to get quiz submissions');
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Get('/getall-submissions')
  getAllQuizSubmissions() {
    try {
      return this.quizService.getAllQuizSubmissions();
    } catch (error) {
      throw failureResponse(
        error.message || 'Failed to get all quiz submissions',
      );
    }
  }

  

  @Get('/getall')
  async getAllQuiz() {
    try {
      return await this.quizService.getAllQuiz();
    } catch (error) {
      if (error.response && error.response.data) {
        throw new HttpException(error.response.data, error.response.status);
      }
      throw failureResponse(
        error.message || 'Failed to get all quizzes',
      );
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Patch('update-quiz/:id')
  async updateQuiz(@Param('id') id: string, @Body() updateData: any) {
    try {
      return this.quizService.updateQuiz(id, updateData);
    } catch (error) {
      throw failureResponse(
        error.message || 'Failed to get all quiz submissions',
      );
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin, Role.moderator)
  @Delete('/delete/:id')
  deleteQuiz(@Param('id') id: string) {
    try {
      return this.quizService.deleteQuiz(id);
    } catch (error) {
      throw failureResponse(error.message || 'Failed to delete quiz.');
    }
  }
}
