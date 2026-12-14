import { Transform } from 'class-transformer';
import {
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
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
}
