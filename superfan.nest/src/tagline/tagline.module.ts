import { Module } from '@nestjs/common';
import { DatabaseModule } from '../config/database/database.module';
import { TaglineController } from './tagline.controller';
import { TaglineService } from './tagline.service';

@Module({
  imports: [DatabaseModule],
  controllers: [TaglineController],
  providers: [TaglineService],
})
export class TaglineModule {}
