import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateTaglineDto } from './update-tagline.dto';

async function validateDto(payload: unknown) {
  const dto = plainToInstance(UpdateTaglineDto, payload);
  const errors = await validate(dto);
  return { dto, errors };
}

describe('UpdateTaglineDto', () => {
  it('trims valid text', async () => {
    const { dto, errors } = await validateDto({ text: '  Know your roots  ' });

    expect(errors).toHaveLength(0);
    expect(dto.text).toBe('Know your roots');
  });

  it('rejects empty, oversized, non-string, and HTML input', async () => {
    const cases: Array<[unknown, string]> = [
      [{ text: '   ' }, 'Tagline cannot be empty.'],
      [{ text: 'a'.repeat(61) }, 'Tagline must be 60 characters or fewer.'],
      [{ text: '<b>hi</b>' }, 'Tagline must be plain text (no HTML).'],
      [{ text: 123 }, 'Tagline must be plain text.'],
    ];

    for (const [payload, expectedMessage] of cases) {
      const { errors } = await validateDto(payload);
      const messages = errors.flatMap((error) => Object.values(error.constraints ?? {}));
      expect(messages).toContain(expectedMessage);
    }
  });
});
