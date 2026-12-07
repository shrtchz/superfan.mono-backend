import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsNotEmpty, IsOptional, IsNumber, IsString, Min } from 'class-validator';
import { Public, Roles } from '../common/decorators';
import { Role } from '../common/enums/role.enum';
import { Permissions } from '../common/decorators/permission.decorator';
import { ApiRoutes } from '../common/enums/routes.enum';
import { JwtGuard } from '../common/guards';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RoleGuard } from '../common/guards/roles.guard';
import { SubAdminDto } from '../user/dto/auth.dto';
import { VersusService } from '../versus/versus.service';
import { AdminService } from './admin.service';
import { AdminProfileService } from './admin-profile.service';

// DTO for the new invite-admin endpoint
class InviteAdminDto {
  @IsEmail()
  email: string;

  /** "owner" | "full" | "restricted" */
  @IsIn(['owner', 'full', 'restricted'])
  accessLevel: 'owner' | 'full' | 'restricted';

  /** Only relevant when accessLevel === "full" */
  @IsOptional()
  @IsBoolean()
  allowManageAdmins?: boolean;

  /** Required when accessLevel === "restricted"; ignored otherwise */
  @IsOptional()
  @IsArray()
  @IsNumber({}, { each: true })
  permissionIds?: number[];
}

class UpdatePointsConversionRateDto {
  @IsInt()
  @Min(1)
  rate: number;

  @IsOptional()
  @IsIn(['quiz', 'ads'])
  category?: 'quiz' | 'ads';
}

class DeclineInviteDto {
  @IsString()
  @IsNotEmpty()
  token: string;
}

@Controller(ApiRoutes.ADMIN)
@UseGuards(JwtGuard, RoleGuard, PermissionGuard)
@Roles(Role.superadmin, Role.subadmin)
export class AdminController {
  constructor(
    private adminService: AdminService,
    private readonly versusService: VersusService,
    private readonly adminProfileService: AdminProfileService,
  ) {}

  @Get('profile')
  getOwnProfile(@Req() req: any) {
    return this.adminProfileService.getProfile(Number(req.user.id));
  }

  @Post('profile/photo')
  @UseInterceptors(
    FileInterceptor('photo', { limits: { fileSize: 5 * 1024 * 1024 } }),
  )
  uploadOwnPhoto(@Req() req: any, @UploadedFile() file: Express.Multer.File) {
    return this.adminProfileService.uploadPhoto(Number(req.user.id), file);
  }

  @Delete('profile/photo')
  removeOwnPhoto(@Req() req: any) {
    return this.adminProfileService.removePhoto(Number(req.user.id));
  }

  @Get('versus/ledger')
  async getVersusLedger(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.versusService.getAdminVersusLedger(
      Number(page) || 1,
      Number(limit) || 10,
    );
  }

  @Get('versus/summary')
  async getVersusSummary() {
    return this.versusService.getAdminVersusSummary();
  }

  @Get('versus/:id/questions/:playerId')
  async getVersusPlayerQuestions(
    @Param('id', ParseIntPipe) id: number,
    @Param('playerId', ParseIntPipe) playerId: number,
  ) {
    return this.versusService.getAdminPlayerQuestions(id, playerId);
  }

  /**
   * POST /api/v1/admin/invite-admin
   *
   * Primary invite endpoint supporting all three access levels:
   *   - "owner"      → Owner / Super Admin (full control + manage all admins)
   *   - "full"       → Full Admin Access (all features, with optional allowManageAdmins)
   *   - "restricted" → Restricted Admin Access (permissionIds list required)
   */
  @Permissions('manage_admins')
  @Post('/invite-admin')
  @HttpCode(HttpStatus.OK)
  async inviteAdmin(
    @Body() body: InviteAdminDto,
    @Req() req: any,
  ): Promise<{ message: string; data?: { id: number } }> {
    if (body.accessLevel === 'owner' && req.user?.roleName !== 'superadmin') {
      throw new ForbiddenException('Only the platform owner can invite an Owner / Super Admin');
    }
    return this.adminService.inviteAdmin(
      body.email,
      req.user.id,
      req.user.username,
      body.accessLevel,
      body.allowManageAdmins ?? false,
      body.permissionIds ?? [],
    );
  }

  /**
   * POST /api/v1/admin/subadmin-invite  (legacy alias)
   * Kept for backwards compatibility with older frontend builds.
   */
  @Permissions('manage_admins')
  @Post('/subadmin-invite')
  @HttpCode(HttpStatus.OK)
  async inviteSubAdmin(
    @Body()
    body: { email: string; permissionIds?: number[]; adminType: string },
    @Req() req: any,
  ): Promise<{ message: string }> {
    if (
      String(body.adminType || '').toLowerCase() === 'superadmin' &&
      req.user?.roleName !== 'superadmin'
    ) {
      throw new ForbiddenException('Only the platform owner can invite an Owner / Super Admin');
    }
    return this.adminService.inviteSubAdmin(
      body.email,
      req.user.id,
      req.user.username,
      body.permissionIds ?? [],
      body.adminType,
    );
  }

  @Permissions('manage_admins')
  @Post('/resend-subadmin-invite')
  @HttpCode(HttpStatus.OK)
  async resendSubAdminInvite(
    @Body() email: { email: string },
  ): Promise<{ message: string }> {
    return this.adminService.resendSubAdminInvite(email.email);
  }

  @Public()
  @Post('/subadmin-signup')
  @HttpCode(HttpStatus.OK)
  async subAdminSignup(@Body() dto: SubAdminDto): Promise<{ message: string }> {
    return this.adminService.acceptInvitedSubAdmin(dto);
  }

  @Public()
  @Post('/accept-invite')
  @HttpCode(HttpStatus.OK)
  async acceptInvite(@Body() dto: DeclineInviteDto) {
    return this.adminService.acceptExistingUserInvite(dto.token);
  }

  @Permissions('manage_admins')
  @Delete('/delete/:adminId')
  async deleteAdmin(
    @Param('adminId') adminId: number,
    @Req() req: any,
  ) {
    return this.adminService.deleteAdmin(adminId, Number(req.user?.id));
  }

  @Permissions('manage_admins')
  @Get('/invites')
  async fetchSubAdminInvite() {
    return this.adminService.fetchSubAdminInvites();
  }

  /**
   * DELETE /api/v1/admin/cancel-invite/:inviteId
   * Cancel (revoke) a pending invite. Also aliased at /revoke-invite/:inviteId.
   */
  @Permissions('manage_admins')
  @Delete('/cancel-invite/:inviteId')
  async cancelInvite(
    @Param('inviteId', ParseIntPipe) inviteId: number,
  ) {
    return this.adminService.deleteSubAdminInvite(inviteId);
  }

  @Permissions('manage_admins')
  @Delete('/revoke-invite/:inviteId')
  async deleteSubAdminInvite(
    @Param('inviteId', ParseIntPipe) inviteId: number,
  ) {
    return this.adminService.deleteSubAdminInvite(inviteId);
  }

  @Public()
  @Get('/invite')
  async getSubAdminByInvitetoken(
    @Query('token') token: string,
  ) {
    return this.adminService.getSubAdminInviteByToken(token);
  }

  @Public()
  @Post('/decline-invite')
  @HttpCode(HttpStatus.OK)
  async declineInvite(@Body() body: DeclineInviteDto) {
    return this.adminService.declineSubAdminInvite(body.token);
  }

  @Roles(Role.superadmin)
  @Get('/stats')
  async getAdminStat() {
    return this.adminService.getAdminStats();
  }

  @Roles(Role.superadmin)
  @Get('/dashboard/admin-count')
  @HttpCode(HttpStatus.OK)
  async getAdminCount() {
    return this.adminService.getAdminCount();
  }

  @Roles(Role.superadmin)
  @Get('/dashboard/client-count')
  @HttpCode(HttpStatus.OK)
  async getClientCount() {
    return this.adminService.getClientCount();
  }

  @Roles(Role.superadmin)
  @Get('/dashboard/invite-count')
  @HttpCode(HttpStatus.OK)
  async getInviteCount() {
    return this.adminService.getPendingInviteCount();
  }

  @Get('/dashboard/points-conversion-rate')
  async getPointsConversionRate(@Query('category') category?: 'quiz' | 'ads') {
    if (category) {
      return this.adminService.getPointsConversionRate(category);
    }
    return this.adminService.getAllPointsConversionRates();
  }

  @Put('/dashboard/points-conversion-rate')
  async updatePointsConversionRate(
    @Body() body: UpdatePointsConversionRateDto,
    @Req() req: any,
  ) {
    this.ensureOwner(req.user);
    return this.adminService.updatePointsConversionRate(body.rate, body.category || 'quiz');
  }

  @Roles(Role.superadmin)
  @Get('/dashboard/pending-invites-count')
  @HttpCode(HttpStatus.OK)
  async getPendingInvitesCount() {
    return this.adminService.getPendingInviteCount();
  }

  /**
   * GET /api/v1/admin/list-admins
   * Lists all admins with optional status filter (active/inactive) and live status counts.
   */
  @Permissions('manage_admins')
  @Get('/list-admins')
  @HttpCode(HttpStatus.OK)
  async listAdmins(
    @Query('page') page: number = 1,
    @Query('perPage') perPage: number = 10,
    @Query('status') status?: string,
  ) {
    return this.adminService.listAdmins({
      page: Number(page) || 1,
      perPage: Number(perPage) || 10,
      status,
    });
  }

  @Permissions('manage_admins')
  @Get('/subadmins')
  @HttpCode(HttpStatus.OK)
  async getSubadmins(
    @Query('page') page: number = 1,
    @Query('perPage') perPage: number = 10,
    @Query('status') status?: string,
  ) {
    return this.adminService.listAdmins({
      page: Number(page) || 1,
      perPage: Number(perPage) || 10,
      status,
    });
  }

  private ensureOwner(user: { roleName?: string } | undefined): void {
    if (user?.roleName !== 'superadmin') {
      throw new ForbiddenException('Only the platform owner can change the points conversion rate');
    }
  }

  /**
   * GET /api/v1/admin/list-clients
   * Lists all clients with all columns, pagination (page, perPage), and status/plan/search filters.
   */
  @Get('/list-clients')
  @HttpCode(HttpStatus.OK)
  async listClients(
    @Query('page') page: number = 1,
    @Query('perPage') perPage: number = 10,
    @Query('status') status?: string,
    @Query('plan') plan?: string,
    @Query('search') search?: string,
  ) {
    return this.adminService.listClients({
      page: Number(page) || 1,
      perPage: Number(perPage) || 10,
      status,
      plan,
      search,
    });
  }

  @Get('/clients')
  @HttpCode(HttpStatus.OK)
  async getClients(
    @Query('page') page: number = 1,
    @Query('perPage') perPage: number = 10,
    @Query('status') status?: string,
    @Query('plan') plan?: string,
    @Query('search') search?: string,
  ) {
    return this.adminService.listClients({
      page: Number(page) || 1,
      perPage: Number(perPage) || 10,
      status,
      plan,
      search,
    });
  }

  @Get('/:roleName')
  async getAdmins(@Param('roleName') roleName: string) {
    return this.adminService.getAdminsbyRole(roleName);
  }

  @Permissions('manage_admins')
  @Get(':id/permissions')
  getSubAdminPermissions(@Param('id') id: number) {
    return this.adminService.getSubAdminWithPermissions(Number(id));
  }

  @Permissions('manage_admins')
  @Post('/demote/:adminId')
  async demoteAdmin(
    @Param('adminId') adminId: number,
    @Req() req: any,
  ) {
    return this.adminService.demoteSubAdminToClient(
      adminId,
      Number(req.user?.id),
    );
  }
}
