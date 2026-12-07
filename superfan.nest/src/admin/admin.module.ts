import { HttpModule } from "@nestjs/axios";
import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { FlutterwaveModule } from '@scwar/nestjs-flutterwave';
import { MailModule } from "../mail/mail.module";
import { TaskModule } from "../tasks/tasks.module";
import { VersusModule } from "../versus/versus.module";
import { WalletModule } from "../wallet/wallet.module";
import { ImageModule } from "../image/image.module";
import { AdminController } from "./admin.controller";
import { AdminProfileService } from "./admin-profile.service";
import { AdminService } from "./admin.service";

@Module({
    imports: [
        ConfigModule,
        MailModule,
        HttpModule,
        FlutterwaveModule,
        TaskModule,
        VersusModule,
        WalletModule,
        ImageModule,
    ],
    controllers: [AdminController],
    providers: [AdminService, AdminProfileService]
})
export class AdminModule {}