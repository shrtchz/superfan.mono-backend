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
  previewImageUrl?: string | null;
  updatedBy: string | null;
}

const EMPTY_TAGLINE: TaglineDto = {
  text: '',
  previewImageUrl: null,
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
      previewImageUrl: parsed.previewImageUrl ?? null,
      updatedBy: parsed.updatedBy ?? null,
      updatedAt: setting.updatedAt ? setting.updatedAt.toISOString() : null,
    };
  }

  async update(
    text: unknown,
    updatedBy: unknown,
    previewImageUrl?: unknown,
  ): Promise<TaglineDto> {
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

    let resolvedPreviewImageUrl: string | null | undefined;
    if (previewImageUrl === undefined) {
      // Preserve existing previewImageUrl when caller only updates text.
      const existing = await this.prisma.platformSetting.findUnique({
        where: { key: TAGLINE_SETTING_KEY },
      });
      const existingParsed = existing ? this.parseStoredValue(existing.value) : null;
      resolvedPreviewImageUrl = existingParsed?.previewImageUrl ?? null;
    } else if (previewImageUrl === null || previewImageUrl === '') {
      resolvedPreviewImageUrl = null;
    } else {
      resolvedPreviewImageUrl = this.normalizeImageUrl(previewImageUrl);
    }

    const actor = this.normalizeActor(updatedBy);
    const stored: StoredTagline = {
      text: trimmed,
      previewImageUrl: resolvedPreviewImageUrl ?? null,
      updatedBy: actor,
    };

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
            previewImageUrl: stored.previewImageUrl,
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
      previewImageUrl: stored.previewImageUrl ?? null,
      updatedBy: stored.updatedBy,
      updatedAt: setting.updatedAt ? setting.updatedAt.toISOString() : null,
    };
  }

  private normalizeImageUrl(raw: unknown): string {
    if (typeof raw !== 'string') {
      throw new BadRequestException('Preview image must be a valid http(s) URL.');
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048) {
      throw new BadRequestException('Preview image must be a valid http(s) URL.');
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Invalid protocol');
      }
      return parsed.toString();
    } catch {
      throw new BadRequestException('Preview image must be a valid http(s) URL.');
    }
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
          previewImageUrl:
            typeof parsed.previewImageUrl === 'string' && parsed.previewImageUrl.trim()
              ? parsed.previewImageUrl.trim()
              : null,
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
