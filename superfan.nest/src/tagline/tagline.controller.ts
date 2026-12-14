import { Body, Controller, Get, Put, Req, UseGuards } from '@nestjs/common';
import { ApiRoutes } from '../common/enums/routes.enum';
import { Role } from '../common/enums/role.enum';
import { RoleGuard } from '../common/guards/roles.guard';
import { Public, Roles } from '../common/decorators';
import { UpdateTaglineDto } from './dto/update-tagline.dto';
import { TaglineService } from './tagline.service';

@Controller(ApiRoutes.TAGLINE)
export class TaglineController {
  constructor(private readonly taglineService: TaglineService) {}

  @Public()
  @Get()
  getTagline() {
    return this.taglineService.get();
  }

  @UseGuards(RoleGuard)
  @Roles(Role.superadmin, Role.subadmin)
  @Put()
  updateTagline(
    @Body() updateTaglineDto: UpdateTaglineDto,
    @Req() req: { user: { id: number; username: string; email: string } },
  ) {
    return this.taglineService.update(updateTaglineDto.text, req.user);
  }
}
