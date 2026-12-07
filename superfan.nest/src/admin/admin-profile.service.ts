import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import sharp from 'sharp';
import { ImageService } from '../image/image.service';
import { prisma } from '../prisma/prisma';

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const PROFILE_PHOTO_FOLDER = 'profile_picture';

type StoredImage = {
  publicId: string;
};

@Injectable()
export class AdminProfileService {
  private readonly logger = new Logger(AdminProfileService.name);

  constructor(private readonly imageService: ImageService) {}

  private async getAdmin(userId: number) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        username: true,
        phone: true,
        roleName: true,
        profilePicture: true,
        profileThumb: true,
        profilePicturePublicId: true,
        profileThumbPublicId: true,
      },
    });
    if (!user || !['superadmin', 'subadmin'].includes(user.roleName)) {
      throw new NotFoundException('Admin profile not found');
    }
    return user;
  }

  async getProfile(userId: number) {
    const user = await this.getAdmin(userId);
    return {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      username: user.username,
      phone: user.phone,
      roleName: user.roleName,
      profilePicture: user.profilePicture,
      profileThumb: user.profileThumb,
      photo_url: user.profilePicture,
      thumb_url: user.profileThumb,
    };
  }

  private async getImageVariants(file: Express.Multer.File) {
    if (!file?.buffer) {
      throw new BadRequestException('A photo file is required.');
    }
    if (file.buffer.byteLength > MAX_PHOTO_BYTES) {
      throw new BadRequestException('Photo must be 5 MB or smaller.');
    }
    if (
      file.mimetype &&
      !['image/jpeg', 'image/jpg', 'image/png'].includes(file.mimetype.toLowerCase())
    ) {
      throw new BadRequestException('Only JPG and PNG photos are allowed.');
    }

    let metadata: sharp.Metadata;
    try {
      metadata = await sharp(file.buffer).metadata();
    } catch {
      throw new BadRequestException('The uploaded file is not a valid JPG or PNG image.');
    }

    if (metadata.format !== 'jpeg' && metadata.format !== 'png') {
      throw new BadRequestException('Only JPG and PNG photos are allowed.');
    }
    if (
      file.mimetype &&
      file.mimetype.toLowerCase() !==
        (metadata.format === 'jpeg' ? 'image/jpeg' : 'image/png') &&
      !(metadata.format === 'jpeg' && file.mimetype.toLowerCase() === 'image/jpg')
    ) {
      throw new BadRequestException('The photo content does not match its file type.');
    }

    const mimeType = metadata.format === 'png' ? 'image/png' : 'image/jpeg';
    const extension = metadata.format === 'png' ? 'png' : 'jpg';
    const resize = (size: number) => {
      const pipeline = sharp(file.buffer)
        .rotate()
        .resize(size, size, { fit: 'cover', position: 'centre' });
      return metadata.format === 'png'
        ? pipeline.png().toBuffer()
        : pipeline.jpeg({ quality: 90 }).toBuffer();
    };

    try {
      const [photo, thumbnail] = await Promise.all([resize(512), resize(128)]);
      return { photo, thumbnail, mimeType, extension };
    } catch {
      throw new BadRequestException('The uploaded photo could not be processed.');
    }
  }

  private async deleteStoredImages(
    images: Array<{
      publicId: string | null;
      url: string | null;
    }>,
  ) {
    const publicIds = new Set(
      images
        .map(
          (image) =>
            image.publicId || this.imageService.getPublicIdFromUrl(image.url),
        )
        .filter((publicId): publicId is string => Boolean(publicId)),
    );
    const failedPublicIds: string[] = [];
    for (const publicId of publicIds) {
      try {
        await this.imageService.deleteFileByPublicId(publicId);
      } catch (error) {
        failedPublicIds.push(publicId);
        this.logger.error(
          `Failed to delete stored profile image ${publicId}`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }
    if (failedPublicIds.length > 0) {
      throw new InternalServerErrorException(
        'The profile was updated, but one or more previous photos could not be deleted from storage.',
      );
    }
  }

  private async cleanupNewImages(images: StoredImage[]) {
    for (const image of images) {
      try {
        await this.imageService.deleteFileByPublicId(image.publicId);
      } catch (error) {
        this.logger.error(
          `Failed to clean up newly uploaded profile image ${image.publicId}`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }
  }

  async uploadPhoto(userId: number, file: Express.Multer.File) {
    const [user, variants] = await Promise.all([
      this.getAdmin(userId),
      this.getImageVariants(file),
    ]);
    const uploadId = randomUUID();
    const newImages: StoredImage[] = [];
    let photoUpload: { url: string; publicId: string };
    let thumbnailUpload: { url: string; publicId: string };

    try {
      photoUpload = await this.imageService.uploadFileWithDetails(
        {
          ...file,
          buffer: variants.photo,
          mimetype: variants.mimeType,
          originalname: `admin-${userId}-${uploadId}.${variants.extension}`,
        },
        PROFILE_PHOTO_FOLDER,
        `admin-${userId}-${uploadId}-512`,
      );
      newImages.push({ publicId: photoUpload.publicId });
      thumbnailUpload = await this.imageService.uploadFileWithDetails(
        {
          ...file,
          buffer: variants.thumbnail,
          mimetype: variants.mimeType,
          originalname: `admin-${userId}-${uploadId}-thumb.${variants.extension}`,
        },
        PROFILE_PHOTO_FOLDER,
        `admin-${userId}-${uploadId}-128`,
      );
      newImages.push({ publicId: thumbnailUpload.publicId });
    } catch (error) {
      await this.cleanupNewImages(newImages);
      throw error;
    }

    let updatedUser;
    try {
      updatedUser = await prisma.user.update({
        where: { id: userId },
        data: {
          profilePicture: photoUpload.url,
          profileThumb: thumbnailUpload.url,
          profilePicturePublicId: photoUpload.publicId,
          profileThumbPublicId: thumbnailUpload.publicId,
        },
        select: { updatedAt: true },
      });
    } catch (error) {
      await this.cleanupNewImages(newImages);
      throw error;
    }

    await this.deleteStoredImages([
      { publicId: user.profilePicturePublicId, url: user.profilePicture },
      { publicId: user.profileThumbPublicId, url: user.profileThumb },
    ]);

    return {
      photo_url: photoUpload.url,
      thumb_url: thumbnailUpload.url,
      updated_at: updatedUser.updatedAt.toISOString(),
    };
  }

  async removePhoto(userId: number) {
    const user = await this.getAdmin(userId);
    await prisma.user.update({
      where: { id: userId },
      data: {
        profilePicture: null,
        profileThumb: null,
        profilePicturePublicId: null,
        profileThumbPublicId: null,
      },
    });

    try {
      await this.deleteStoredImages([
        { publicId: user.profilePicturePublicId, url: user.profilePicture },
        { publicId: user.profileThumbPublicId, url: user.profileThumb },
      ]);
    } catch (error) {
      this.logger.error(
        `Admin ${userId} photo was removed from the profile but storage cleanup failed`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new InternalServerErrorException(
        'The profile photo was removed, but the stored image could not be deleted.',
      );
    }

    return { photo_url: null };
  }
}
