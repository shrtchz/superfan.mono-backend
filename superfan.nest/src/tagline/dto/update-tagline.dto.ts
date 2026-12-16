import { Transform } from 'class-transformer';
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import {
  TAGLINE_MAX_LENGTH,
} from '../tagline.constants';

export class UpdateTaglineDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Tagline must be plain text.' })
  @IsNotEmpty({ message: 'Tagline cannot be empty.' })
  @MaxLength(TAGLINE_MAX_LENGTH, {
    message: `Tagline must be ${TAGLINE_MAX_LENGTH} characters or fewer.`,
  })
  @Matches(/^[^<>]*$/, { message: 'Tagline must be plain text (no HTML).' })
  text: string;

  @IsOptional()
  @Transform(({ value }) => {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed === '' ? null : trimmed;
    }
    return value;
  })
  @ValidateIf((_, value) => value !== null && value !== undefined)
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true },
    { message: 'Preview image must be a valid http(s) URL.' },
  )
  @MaxLength(2048, { message: 'Preview image URL is too long.' })
  previewImageUrl?: string | null;
}
