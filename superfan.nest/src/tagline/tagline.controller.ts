import { Body, Controller, Get, Put, Req } from '@nestjs/common';
import { Public, Roles } from '../common/decorators';
import { Role } from '../common/enums/role.enum';
import { ApiRoutes } from '../common/enums/routes.enum';
import { UpdateTaglineDto } from './dto/update-tagline.dto';
import { TaglineService } from './tagline.service';

@Controller(ApiRoutes.TAGLINE)
export class TaglineController {
  constructor(private readonly taglineService: TaglineService) {}

  @Public()
  @Get()
  get() {
    return this.taglineService.get();
  }

  @Roles(Role.superadmin, Role.subadmin)
  @Put()
  update(@Body() dto: UpdateTaglineDto, @Req() req: any) {
    const actor =
      typeof req?.user?.username === 'string' ? req.user.username : null;
    return this.taglineService.update(dto.text, actor, dto.previewImageUrl);
  }
}
