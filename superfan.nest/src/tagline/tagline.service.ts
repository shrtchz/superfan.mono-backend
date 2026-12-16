import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ActivityType } from '@prisma/client';
import { PrismaService } from '../config/database/prisma.service';
import {
  TAGLINE_MAX_LENGTH,
  TAGLINE_SETTING_KEY,
  TaglineDto,
} from './tagline.constants';

interface StoredTagline {
  text: string;
  updatedBy: string | null;
}

const EMPTY_TAGLINE: TaglineDto = {
  text: '',
  updatedBy: null,
  updatedAt: null,
};

@Injectable()
export class TaglineService {
  private readonly logger = new Logger(TaglineService.name);

  constructor(private readonly prisma: PrismaService) {}

  async get(): Promise<TaglineDto> {
    const setting = await this.prisma.platformSetting.findUnique({
      where: { key: TAGLINE_SETTING_KEY },
    });

    if (!setting) {
      return { ...EMPTY_TAGLINE };
    }

    const parsed = this.parseStoredValue(setting.value);
    if (!parsed) {
      this.logger.warn(
        `Malformed ${TAGLINE_SETTING_KEY} setting ignored`,
      );
      return { ...EMPTY_TAGLINE };
    }

    return {
      text: parsed.text,
      updatedBy: parsed.updatedBy ?? null,
      updatedAt: setting.updatedAt ? setting.updatedAt.toISOString() : null,
    };
  }

  async update(text: unknown, updatedBy: unknown): Promise<TaglineDto> {
    const trimmed = typeof text === 'string' ? text.trim() : '';

    if (!trimmed) {
      throw new BadRequestException('Tagline cannot be empty.');
    }

    if (trimmed.length > TAGLINE_MAX_LENGTH) {
      throw new BadRequestException(
        `Tagline must be ${TAGLINE_MAX_LENGTH} characters or fewer.`,
      );
    }

    if (/[<>]/.test(trimmed)) {
      throw new BadRequestException('Tagline must be plain text (no HTML).');
    }

    const actor = this.normalizeActor(updatedBy);
    const stored: StoredTagline = { text: trimmed, updatedBy: actor };

    const setting = await this.prisma.platformSetting.upsert({
      where: { key: TAGLINE_SETTING_KEY },
      update: { value: JSON.stringify(stored) },
      create: {
        key: TAGLINE_SETTING_KEY,
        value: JSON.stringify(stored),
      },
    });

    try {
      const adminHandle = actor || 'admin';
      const headline = `Tagline updated by Admin @${adminHandle}: '${stored.text}'`;
      await (this.prisma as any).activityMonitor?.create?.({
        data: {
          type: ActivityType.content_approved,
          actorName: adminHandle,
          actorEmail: '',
          metadata: {
            eventType: 'tagline_updated',
            label: 'Tagline updated',
            headline,
            tagline: stored.text,
            actorUsername: adminHandle,
          },
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to log tagline update activity: ${err instanceof Error ? err.message : err}`,
      );
    }

    return {
      text: stored.text,
      updatedBy: stored.updatedBy,
      updatedAt: setting.updatedAt ? setting.updatedAt.toISOString() : null,
    };
  }

  private parseStoredValue(raw: string): StoredTagline | null {
    if (!raw) {
      return null;
    }

    try {
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.text === 'string'
      ) {
        return {
          text: parsed.text.trim(),
          updatedBy:
            typeof parsed.updatedBy === 'string' && parsed.updatedBy.trim()
              ? parsed.updatedBy.trim()
              : null,
        };
      }
      return null;
    } catch {
      // Legacy rows may contain a bare string rather than JSON.
      const legacyText = raw.trim();
      return legacyText ? { text: legacyText, updatedBy: null } : null;
    }
  }

  private normalizeActor(updatedBy: unknown): string | null {
    if (typeof updatedBy !== 'string') {
      return null;
    }
    const normalized = updatedBy.trim().replace(/^@+/, '');
    return normalized || null;
  }
}
