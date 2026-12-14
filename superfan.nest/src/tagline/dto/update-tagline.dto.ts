import {
  IsNotEmpty,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

export class UpdateTaglineDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  @Matches(/^[^<>]*$/, { message: 'Tagline must be plain text (no HTML).' })
  text: string;
}
