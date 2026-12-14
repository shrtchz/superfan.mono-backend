import { Injectable } from '@nestjs/common';
import { ActivityType } from '@prisma/client';
import { prisma } from '../prisma/prisma';

export interface TaglineResult {
  text: string;
  updatedBy: string | null;
  updatedAt: Date | null;
}

export interface TaglineActor {
  id: number;
  username: string;
  email: string;
}

@Injectable()
export class TaglineService {
  async get(): Promise<TaglineResult> {
    const tagline = await prisma.tagline.findFirst({
      orderBy: { id: 'asc' },
    });

    return {
      text: tagline?.text ?? '',
      updatedBy: tagline?.updatedByUsername ?? null,
      updatedAt: tagline?.updatedAt ?? null,
    };
  }

  async update(text: string, actor: TaglineActor): Promise<TaglineResult> {
    const cleanText = text.trim();

    const tagline = await prisma.$transaction(async (tx) => {
      const existing = await tx.tagline.findFirst({
        orderBy: { id: 'asc' },
      });

      const updated = existing
        ? await tx.tagline.update({
            where: { id: existing.id },
            data: {
              text: cleanText,
              updatedById: actor.id,
              updatedByUsername: actor.username,
            },
          })
        : await tx.tagline.create({
            data: {
              text: cleanText,
              updatedById: actor.id,
              updatedByUsername: actor.username,
            },
          });

      await tx.activityMonitor.create({
        data: {
          type: ActivityType.tagline_updated,
          actorId: actor.id,
          actorName: actor.username,
          actorEmail: actor.email,
          metadata: {
            tagline: cleanText,
            label: `Tagline updated by Admin @${actor.username}: '${cleanText}'`,
          },
        },
      });

      return updated;
    });

    return {
      text: tagline.text,
      updatedBy: tagline.updatedByUsername,
      updatedAt: tagline.updatedAt,
    };
  }
}
