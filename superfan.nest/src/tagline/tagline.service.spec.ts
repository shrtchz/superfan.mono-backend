import { TaglineService } from './tagline.service';
import { TAGLINE_SETTING_KEY } from './tagline.constants';

describe('TaglineService', () => {
  let service: TaglineService;
  let prismaMock: any;

  beforeEach(() => {
    prismaMock = {
      platformSetting: {
        findUnique: jest.fn(),
        upsert: jest.fn(),
      },
    };
    service = new TaglineService(prismaMock);
  });

  it('returns empty defaults when no tagline has been saved', async () => {
    prismaMock.platformSetting.findUnique.mockResolvedValue(null);

    await expect(service.get()).resolves.toEqual({
      text: '',
      previewImageUrl: null,
      updatedBy: null,
      updatedAt: null,
    });
  });

  it('returns persisted tagline with actor and timestamp', async () => {
    const updatedAt = new Date('2026-12-14T10:00:00.000Z');
    prismaMock.platformSetting.findUnique.mockResolvedValue({
      key: TAGLINE_SETTING_KEY,
      value: JSON.stringify({ text: 'Know your roots', updatedBy: 'ada' }),
      updatedAt,
    });

    await expect(service.get()).resolves.toEqual({
      text: 'Know your roots',
      previewImageUrl: null,
      updatedBy: 'ada',
      updatedAt: updatedAt.toISOString(),
    });
  });

  it('falls back to empty defaults for malformed settings', async () => {
    prismaMock.platformSetting.findUnique.mockResolvedValue({
      key: TAGLINE_SETTING_KEY,
      value: '{"unexpected":true}',
      updatedAt: new Date(),
    });

    await expect(service.get()).resolves.toEqual({
      text: '',
      previewImageUrl: null,
      updatedBy: null,
      updatedAt: null,
    });
  });

  it('trims, normalizes actor, and upserts the tagline', async () => {
    const updatedAt = new Date('2026-12-14T10:05:00.000Z');
    prismaMock.platformSetting.findUnique.mockResolvedValue(null);
    prismaMock.platformSetting.upsert.mockResolvedValue({
      key: TAGLINE_SETTING_KEY,
      value: JSON.stringify({
        text: 'Know your roots',
        previewImageUrl: null,
        updatedBy: 'ada',
      }),
      updatedAt,
    });

    const result = await service.update('  Know your roots  ', ' @ada ');

    expect(prismaMock.platformSetting.upsert).toHaveBeenCalledWith({
      where: { key: TAGLINE_SETTING_KEY },
      update: {
        value: JSON.stringify({
          text: 'Know your roots',
          previewImageUrl: null,
          updatedBy: 'ada',
        }),
      },
      create: {
        key: TAGLINE_SETTING_KEY,
        value: JSON.stringify({
          text: 'Know your roots',
          previewImageUrl: null,
          updatedBy: 'ada',
        }),
      },
    });
    expect(result).toEqual({
      text: 'Know your roots',
      previewImageUrl: null,
      updatedBy: 'ada',
      updatedAt: updatedAt.toISOString(),
    });
  });

  it('persists a valid https previewImageUrl and rejects non-http(s) URLs', async () => {
    const updatedAt = new Date('2026-12-14T10:10:00.000Z');
    const url = 'https://res.cloudinary.com/superfan/image/upload/v1/og.png';
    prismaMock.platformSetting.upsert.mockResolvedValue({
      key: TAGLINE_SETTING_KEY,
      value: JSON.stringify({
        text: 'Know your roots',
        previewImageUrl: url,
        updatedBy: 'ada',
      }),
      updatedAt,
    });

    const result = await service.update('Know your roots', 'ada', url);
    expect(result.previewImageUrl).toBe(url);

    await expect(
      service.update('Know your roots', 'ada', 'javascript:alert(1)'),
    ).rejects.toThrow('Preview image must be a valid http(s) URL.');
  });

  it.each([
    ['', 'Tagline cannot be empty.'],
    ['   ', 'Tagline cannot be empty.'],
    ['a'.repeat(61), 'Tagline must be 60 characters or fewer.'],
    ['<b>tagline</b>', 'Tagline must be plain text (no HTML).'],
  ])('rejects invalid input %p', async (text, message) => {
    await expect(service.update(text, 'ada')).rejects.toThrow(message);
    expect(prismaMock.platformSetting.upsert).not.toHaveBeenCalled();
  });

  it('accepts exactly 60 characters', async () => {
    const text = 'a'.repeat(60);
    prismaMock.platformSetting.upsert.mockResolvedValue({
      key: TAGLINE_SETTING_KEY,
      value: JSON.stringify({ text, updatedBy: 'ada' }),
      updatedAt: new Date(),
    });

    await expect(service.update(text, 'ada')).resolves.toMatchObject({ text });
  });
});
