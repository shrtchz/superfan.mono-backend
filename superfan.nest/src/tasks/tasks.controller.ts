import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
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
} from '@nestjs/common';
import { Response } from 'express';
import { Roles } from '../common/decorators';
import { Role } from '../common/enums/role.enum';
import { ApiRoutes } from '../common/enums/routes.enum';
import { JwtGuard } from '../common/guards';
import { RoleGuard } from '../common/guards/roles.guard';
import { AdminMemoDto, CreateClientHistoryDto, CreatePayoutDto, GetClientHistoryDto, GetTasksQueryDto, TaskDto, TaskMessageDto } from './dto/task.dto';
import { TaskService } from './tasks.service';

@Controller(ApiRoutes.TASK)
@UseGuards(JwtGuard)
export class TaskController {
  constructor(private taskService: TaskService) {}

  private isAdmin(req: any): boolean {
    return (
      req.user?.roleName === Role.superadmin ||
      req.user?.roleName === Role.subadmin
    );
  }

  private assertOwnerOrAdmin(req: any, targetUserId: number): void {
    if (!this.isAdmin(req) && Number(req.user?.id) !== Number(targetUserId)) {
      throw new ForbiddenException('You can only access your own resources');
    }
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin)
  @Post('/create-task')
  @HttpCode(HttpStatus.OK)
  async createTask(@Body() dto: TaskDto, @Req() req: any) {
    return this.taskService.createTask({
      ...dto,
      assignerId: Number(req.user.id),
    });
  }

  @UseGuards(RoleGuard)
  @Roles(Role.subadmin)
  @Post('/create-memo')
  @HttpCode(HttpStatus.OK)
  async createMemo(@Body() dto: AdminMemoDto, @Req() req: any) {
    return this.taskService.createMemo({
      ...dto,
      assignerId: Number(req.user.id),
    });
  }

  @Post('/send-message')
  async sendMessage(
    @Body()
    dto: TaskMessageDto,
    @Req() req: any,
  ) {
    return this.taskService.sendMessage({
      ...dto,
      senderId: Number(req.user.id),
    });
  }

  @Get('/:taskId/messages')
  @HttpCode(HttpStatus.OK)
  async fetchMessages(
    @Param('taskId') taskId: number,
    @Req() req: any,
  ) {
    return this.taskService.fetchMessages(Number(taskId), Number(req.user.id));
  }

  // ✏️ Edit
  @Patch('/edit-task-message/:id')
  editMessage(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { userId?: number; message: string },
    @Req() req: any,
  ) {
    return this.taskService.editMessage(
      id,
      Number(req.user.id),
      body.message,
    );
  }

  // 🗑 Delete
  @Delete('/delete-task-message/:messageId')
  deleteMessage(
    @Param('messageId') messageId: string,
    @Req() req: any,
  ) {
    return this.taskService.deleteMessage(
      messageId,
      Number(req.user.id),
    );
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Put('/:id/edit-task')
  @HttpCode(HttpStatus.OK)
  async editTask(
    @Param('id') id: string,
    @Body() dto: TaskDto,
    @Req() req: any,
  ) {
    return this.taskService.updateTask(id, dto, Number(req.user.id));
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Patch('/:id')
  @HttpCode(HttpStatus.OK)
  async patchTask(
    @Param('id') id: string,
    @Body() dto: TaskDto,
    @Req() req: any,
  ) {
    return this.taskService.updateTask(id, dto, Number(req.user.id));
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Get('/recent-activities')
  @HttpCode(HttpStatus.OK)
  getRecent() {
    return this.taskService.getRecentActivities();
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin)
  @Delete('/activity/activities')
  deleteAllActivities() {
    return this.taskService.deleteAllActivities();
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin)
  @Delete('/tasks')
  deleteAllTasks(@Req() req: any) {
    return this.taskService.deleteAllTasks(Number(req.user.id));
  }

  @Get('/')
  @HttpCode(HttpStatus.OK)
  getAllTasks(@Req() req: any) {
    return this.taskService.findAllTasks(Number(req.user.id));
  }

  @Get('/referrals/:userId')
  @HttpCode(HttpStatus.OK)
  getMyReferralSummary(
    @Param('userId', ParseIntPipe) userId: number,
    @Req() req: any,
  ) {
    this.assertOwnerOrAdmin(req, userId);
    const effectiveUserId = this.isAdmin(req) ? userId : req.user.id;
    return this.taskService.getMyReferralSummary(effectiveUserId);
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Post('/create-client-history')
  async createClientHistory(
    @Body()
    dto: CreateClientHistoryDto,
  ) {
    return this.taskService.createClientHistory(dto);
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Get('/client-history')
  async getClientHistory(
    @Query()
    dto: GetClientHistoryDto,
  ) {
    return this.taskService.getClientHistory(dto);
  }

  @Get(':userId/tasks')
  findTasks(
    @Param('userId') userId: string,
    @Query() query: GetTasksQueryDto,
    @Req() req: any,
  ) {
    if (Number(req.user?.id) !== Number(userId)) {
      throw new ForbiddenException('You can only access your own tasks');
    }
    return this.taskService.findTasksByUserId(Number(req.user.id), query.status);
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Post('/create-user-payout')
  async createUserPayouts(
    @Body()
    dto: CreatePayoutDto,
  ) {
    return this.taskService.createUserPayout(dto);
  }

  @Get(':userId/payout/details')
  getPayouts(
    @Param('userId') userId: string,
    @Req() req: any,
  ) {
    this.assertOwnerOrAdmin(req, +userId);
    const effectiveUserId = this.isAdmin(req) ? +userId : req.user.id;
    return this.taskService.getUserPayoutDetail(effectiveUserId);
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Get('/payout/all')
  getAllPayouts() {
    return this.taskService.getAllPayouts();
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Get('/jobs')
  getJobs() {
    return this.taskService.getCronJobs();
  }

//   @Get('/users/:userId/payouts/export')
// async exportUserPayouts(
//   @Param('userId') userId: number,
//   @Res() res: Response,
//   @Req() req: any,
//   @Query('format') format: 'pdf' | 'csv' = 'pdf',
// ) {
//   // ✅ Authorization check (example)
//   if (!req.user || req.user.role !== 'superadmin') {
//     throw new ForbiddenException('Unauthorized access');
//   }

//   if (format === 'pdf') {
//     return this.taskService.exportPayoutsToPDF(userId, res);
//   }

//   if (format === 'csv') {
//     return this.taskService.exportPayoutsToCSV(userId, res);
//   }

//   throw new BadRequestException('Invalid format');
// }

// @Get('/users/:userId/payouts/export')
// async exportUserPayouts(
//   @Param('userId', ParseIntPipe) userId: number,
//   // @Res() res: Response,
//   @Req() req: any,
//   @Header('Content-Type', 'text/csv'),
// @Header('Content-Disposition', 'attachment; filename=payouts.csv'),
//   @Query('format') format: 'pdf' | 'csv' | 'excel' = 'pdf',
//   @Query('range') range: 'ALL' | 'LAST_MONTH' | 'LAST_QUARTER' | 'LAST_YEAR' | 'CUSTOM' = 'ALL',
//   @Query('startDate') startDate?: string,
//   @Query('endDate') endDate?: string,
// ) {
//   // ✅ Authorization check
//   if (!req.user || req.user.role !== 'superadmin') {
//     throw new ForbiddenException('Unauthorized access');
//   }

//   // ✅ Validate CUSTOM range
//   if (range === 'CUSTOM' && (!startDate || !endDate)) {
//     throw new BadRequestException(
//       'startDate and endDate are required for CUSTOM range',
//     );
//   }

//   // ✅ Normalize format
//   const normalizedFormat = format?.toLowerCase();

//   if (normalizedFormat === 'pdf') {
//     return this.taskService.exportPayoutsToPDF(
//       userId,
//       range,
//       startDate,
//       endDate,
//     );
//   }

//   if (normalizedFormat === 'csv') {
//     return this.taskService.exportPayoutsToCSV(
//       userId,
//       range,
//       startDate,
//       endDate,
//     );
//   }

//   if (normalizedFormat === 'excel') {
//   return this.taskService.exportPayoutsToExcel(
//     userId,
//     // res,
//     range,
//     startDate,
//     endDate,
//   );
// }

//   throw new BadRequestException('Invalid format. Use pdf or csv');
// }

// @Get('/users/:userId/payouts/export')
// async exportUserPayouts(
//   @Param('userId', ParseIntPipe) userId: number,
//   @Req() req: any,
//   @Query('format') format: 'pdf' | 'csv' | 'excel' = 'pdf',
//   @Query('range') range: 'ALL' | 'LAST_MONTH' | 'LAST_QUARTER' | 'LAST_YEAR' | 'CUSTOM' = 'ALL',
//   @Query('startDate') startDate?: string,
//   @Query('endDate') endDate?: string,
// ) {
//   if (!req.user || req.user.role !== 'superadmin') {
//     throw new ForbiddenException('Unauthorized access');
//   }

//   if (range === 'CUSTOM' && (!startDate || !endDate)) {
//     throw new BadRequestException('startDate and endDate are required for CUSTOM range');
//   }

//   const normalizedFormat = format?.toLowerCase();

//   if (normalizedFormat === 'pdf') {
//     return this.taskService.exportPayoutsToPDF(userId, range, startDate, endDate);
//   }

//   if (normalizedFormat === 'csv') {
//     return this.taskService.exportPayoutsToCSV(userId, range, startDate, endDate);
//   }

//   if (normalizedFormat === 'excel') {
//     return this.taskService.exportPayoutsToExcel(userId, range, startDate, endDate);
//   }

//   throw new BadRequestException('Invalid format. Use pdf, csv, or excel');
// }

// @Get('/users/:userId/payouts/export')
// async exportUserPayouts(
//   @Param('userId', ParseIntPipe) userId: number,
//   @Req() req: any,
//   @Res() res: Response,
//   @Query('format') format: 'pdf' | 'csv' | 'excel' = 'pdf',
//   @Query('range') range: 'ALL' | 'LAST_MONTH' | 'LAST_QUARTER' | 'LAST_YEAR' | 'CUSTOM' = 'ALL',
//   @Query('startDate') startDate?: string,
//   @Query('endDate') endDate?: string,
// ) {
//   if (!req.user || req.user.role !== 'superadmin') {
//     throw new ForbiddenException('Unauthorized access');
//   }

//   if (range === 'CUSTOM' && (!startDate || !endDate)) {
//     throw new BadRequestException('startDate and endDate are required for CUSTOM range');
//   }

//   const normalizedFormat = format?.toLowerCase();

//   if (normalizedFormat === 'pdf') {
//     return this.taskService.exportPayoutsToPDF(userId, res, range, startDate, endDate);
//   }

//   if (normalizedFormat === 'csv') {
//     return this.taskService.exportPayoutsToCSV(userId, res, range, startDate, endDate);
//   }

//   if (normalizedFormat === 'excel') {
//     return this.taskService.exportPayoutsToExcel(userId, res, range, startDate, endDate);
//   }

//   throw new BadRequestException('Invalid format. Use pdf, csv, or excel');
// }


@Get('/users/:userId/payouts/export')
async exportUserPayouts(
  @Param('userId', ParseIntPipe) userId: number,
  @Req() req: any,
  @Res({ passthrough: false }) res: Response,
  @Query('format') format: 'pdf' | 'csv' | 'excel' = 'pdf',
  @Query('range')
  range:
    | 'ALL'
    | 'LAST_MONTH'
    | 'LAST_QUARTER'
    | 'LAST_YEAR'
    | 'CUSTOM' = 'ALL',
  @Query('startDate') startDate?: string,
  @Query('endDate') endDate?: string,
) {
  if (!req.user || req.user.roleName !== 'superadmin') {
    throw new ForbiddenException('Unauthorized access');
  }

  if (range === 'CUSTOM' && (!startDate || !endDate)) {
    throw new BadRequestException(
      'startDate and endDate are required for CUSTOM range',
    );
  }

  const normalizedFormat = format?.toLowerCase();

  if (normalizedFormat === 'pdf') {
    const pdfBuffer = await this.taskService.exportPayoutsToPDF(
      userId,
      range,
      startDate,
      endDate,
    );

    res.setHeader(
      'Content-Disposition',
      `attachment; filename=payouts_${userId}.pdf`,
    );

    res.setHeader('Content-Type', 'application/pdf');

    return res.send(pdfBuffer);
  }

  if (normalizedFormat === 'csv') {
    const csv = await this.taskService.exportPayoutsToCSV(
      userId,
      range,
      startDate,
      endDate,
    );

    res.setHeader(
      'Content-Disposition',
      `attachment; filename=payouts_${userId}.csv`,
    );

    res.setHeader('Content-Type', 'text/csv');

    return res.send(csv);
  }

  if (normalizedFormat === 'excel') {
    const excelBuffer = await this.taskService.exportPayoutsToExcel(
      userId,
      range,
      startDate,
      endDate,
    );

    res.setHeader(
      'Content-Disposition',
      `attachment; filename=payouts_${userId}.xlsx`,
    );

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );

    return res.send(excelBuffer);
  }

  throw new BadRequestException(
    'Invalid format. Use pdf, csv, or excel',
  );
}

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Delete('/activity/:id')
  deleteActivity(@Param('id') id: number) {
    return this.taskService.deleteActivity(id);
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Delete('/delete-task/:id')
  deleteTaskById(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.taskService.deleteTasks(id, Number(req.user.id));
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Delete('/tasks/:id')
  deleteTask(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.taskService.deleteTasks(id, Number(req.user.id));
  }
}
