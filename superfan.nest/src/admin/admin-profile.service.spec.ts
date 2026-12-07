import { BadRequestException } from '@nestjs/common';
import sharp from 'sharp';
import { AdminProfileService } from './admin-profile.service';
import { ImageService } from '../image/image.service';
import { prisma } from '../prisma/prisma';

jest.mock('../prisma/prisma', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  },
}));

describe('AdminProfileService', () => {
  const admin = {
    id: 7,
    firstName: 'Ada',
    lastName: 'Owner',
    email: 'ada@example.test',
    username: 'ada',
    phone: null,
    roleName: 'superadmin',
    profilePicture: null,
    profileThumb: null,
    profilePicturePublicId: null,
    profileThumbPublicId: null,
  };
  let service: AdminProfileService;
  let uploadedBuffers: Buffer[];
  let imageService: {
    uploadFileWithDetails: jest.Mock;
    deleteFileByPublicId: jest.Mock;
    getPublicIdFromUrl: jest.Mock;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    uploadedBuffers = [];
    imageService = {
      uploadFileWithDetails: jest.fn().mockImplementation(async (file: Express.Multer.File) => {
        uploadedBuffers.push(file.buffer);
        const index = uploadedBuffers.length;
        return {
          url: `https://cdn.example.test/${index}.jpg`,
          publicId: `site_assets/profile/profile_picture/${index}`,
        };
      }),
      deleteFileByPublicId: jest.fn().mockResolvedValue(undefined),
      getPublicIdFromUrl: jest.fn().mockReturnValue(null),
    };
    service = new AdminProfileService(imageService as unknown as ImageService);
    jest.mocked(prisma.user.findUnique).mockResolvedValue(admin as never);
    jest.mocked(prisma.user.update).mockResolvedValue({
      updatedAt: new Date('2026-12-07T12:00:00.000Z'),
    } as never);
  });

  it.each([
    ['JPG', 'image/jpeg', 'jpeg'],
    ['PNG', 'image/png', 'png'],
  ])('stores square 512px and 128px variants for %s', async (_label, mimeType, format) => {
    let pipeline = sharp({
      create: {
        width: 800,
        height: 400,
        channels: 3,
        background: '#ff0000',
      },
    });
    const source = await (format === 'png'
      ? pipeline.png().toBuffer()
      : pipeline.jpeg().toBuffer());

    const result = await service.uploadPhoto(7, {
      buffer: source,
      mimetype: mimeType,
      originalname: `admin.${format}`,
      fieldname: 'photo',
      encoding: '7bit',
      size: source.byteLength,
      destination: '',
      filename: '',
      path: '',
      stream: undefined as never,
    });

    expect(result).toEqual({
      photo_url: 'https://cdn.example.test/1.jpg',
      thumb_url: 'https://cdn.example.test/2.jpg',
      updated_at: '2026-12-07T12:00:00.000Z',
    });
    expect(uploadedBuffers).toHaveLength(2);
    await expect(sharp(uploadedBuffers[0]).metadata()).resolves.toMatchObject({
      width: 512,
      height: 512,
      format,
    });
    await expect(sharp(uploadedBuffers[1]).metadata()).resolves.toMatchObject({
      width: 128,
      height: 128,
      format,
    });
    expect((await sharp(uploadedBuffers[0]).metadata()).exif).toBeUndefined();
  });

  it('rejects photos larger than 5 MB', async () => {
    await expect(
      service.uploadPhoto(7, {
        buffer: Buffer.alloc(5 * 1024 * 1024 + 1),
        mimetype: 'image/jpeg',
        originalname: 'large.jpg',
        fieldname: 'photo',
        encoding: '7bit',
        size: 5 * 1024 * 1024 + 1,
        destination: '',
        filename: '',
        path: '',
        stream: undefined as never,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(imageService.uploadFileWithDetails).not.toHaveBeenCalled();
  });

  it('rejects GIF content even when the multipart type claims PNG', async () => {
    await expect(
      service.uploadPhoto(7, {
        buffer: Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64'),
        mimetype: 'image/png',
        originalname: 'photo.png',
        fieldname: 'photo',
        encoding: '7bit',
        size: 26,
        destination: '',
        filename: '',
        path: '',
        stream: undefined as never,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(imageService.uploadFileWithDetails).not.toHaveBeenCalled();
  });
});
