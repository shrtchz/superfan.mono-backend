import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { tap } from 'rxjs/operators';
import { prisma } from '../../prisma/prisma';


@Injectable()
export class FlutterwaveSyncInterceptor implements NestInterceptor {
  private lastUpdatedAt = 0;

  async updateLastSync() {
    const now = Date.now();
    if (now - this.lastUpdatedAt < 60_000) return;
    this.lastUpdatedAt = now;

    const processor = await prisma.paymentProcessor.findFirst({
      where: { name: 'flutterwave' },
      select: { id: true },
    });
    if (!processor) return;

    await prisma.paymentProcessor.update({
      where: { id: processor.id },
      data: { lastSync: new Date() },
    });
  }

  intercept(context: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(
      tap(async () => {
        await this.updateLastSync();
      }),
    );
  }
}