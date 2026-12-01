import { TestLevel } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';

export class CreateQuizDto {
  @IsString()
  testQuiz: string;

  @IsEnum(TestLevel)
  testLevel: TestLevel;

  @IsString()
  subject: string;

  @IsString()
  question: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ImageLink: string[];

  @IsOptional()
  @IsBoolean()
  isTypedAnswer: boolean;

  @IsOptional()
  @IsBoolean()
  typedAnswer: boolean;

  @IsOptional()
  @IsBoolean()
  isRandom: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  options: string[];

  @IsOptional()
  @IsString()
  answer: string;
}

export class RecordAnswerDto {
  @IsString()
  @IsNotEmpty()
  quizId: string;

  @IsString()
  @IsNotEmpty()
  selectedAnswer: string;
}

export class CreateLiveQuizDto {
  @IsString()
  question: string;

  @IsOptional()
  @IsString({ each: true })
  imageLink: string[];

  @IsArray()
  @IsOptional()
  @IsString({ each: true })
  options: string[];

  @IsString()
  answer: string;

  @IsNumber()
  recipients: number;

  @IsOptional()
  @IsBoolean()
  isTypedAnswer: boolean;

  @IsOptional()
  @IsBoolean()
  isRandom: boolean;

  @IsOptional()
  @IsBoolean()
  showAnswer: boolean;

  @IsOptional()
  @IsNumber()
  totalPrize: number;

  @IsOptional()
  @IsNumber()
  unitPrize: number;

  @IsOptional()
  @IsString()
  quizScheduleDate: string;

  @IsOptional()
  @IsString()
  quizFinishDate: string;

  @IsOptional()
  @IsNumber()
  jackpotAmount: number;

  @IsOptional()
  @IsBoolean()
  postQuizToComment?: boolean;

  @IsOptional()
  @IsBoolean()
  postToComments?: boolean;

  @IsOptional()
  @IsNumber()
  createdByUserId?: number;

  @IsOptional()
  @IsString()
  createdByName?: string;

  @IsOptional()
  @IsString()
  createdByUsername?: string;

  @IsOptional()
  @IsString()
  createdByAvatar?: string;
}

export class UpdateLiveQuizDto {
  @IsOptional()
  @IsString()
  question?: string;

  @IsOptional()
  @IsString({ each: true })
  imageLink?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  options?: string[];

  @IsOptional()
  @IsString()
  answer?: string;

  @IsOptional()
  @IsString()
  typedAnswer?: string;

  @IsOptional()
  @IsNumber()
  recipients?: number;

  @IsOptional()
  @IsBoolean()
  isTypedAnswer?: boolean;

  @IsOptional()
  @IsBoolean()
  showAnswer?: boolean;

  @IsOptional()
  @IsBoolean()
  postQuizToComment?: boolean;

  @IsOptional()
  @IsBoolean()
  postToComments?: boolean;

  @IsOptional()
  @IsNumber()
  createdByUserId?: number;

  @IsOptional()
  @IsString()
  createdByName?: string;

  @IsOptional()
  @IsString()
  createdByUsername?: string;

  @IsOptional()
  @IsString()
  createdByAvatar?: string;

  @IsOptional()
  @IsNumber()
  totalPrize?: number;

  @IsOptional()
  @IsNumber()
  unitPrize?: number;

  @IsOptional()
  @IsNumber()
  jackpotAmount?: number;

  @IsOptional()
  @IsString()
  quizScheduleDate?: string;

  @IsOptional()
  @IsString()
  quizFinishDate?: string;

  @IsOptional()
  @IsString()
  customCountdownLabelBefore?: string;

  @IsOptional()
  @IsString()
  customCountdownLabelDuring?: string;

  @IsOptional()
  @IsString()
  customCountdownLabelAfter?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CustomCountdownLabelDto)
  customCountdownLabels?: CustomCountdownLabelDto[];
}

export class CustomCountdownLabelDto {
  @IsString()
  id: string;

  @IsString()
  phase: 'before' | 'during' | 'after';

  @IsString()
  text: string;
}

export class startRandomQuiz {
  @IsOptional()
  @IsString()
  quizId: string;

    
  // @IsOptional()
  // @IsNumber()
  // userId: number;

    @IsOptional()
  @Type(() => Number)
  @IsNumber()
  userId?: number;
}

export class GetQuizWithPreferencesDto {
  @IsString()
  @IsOptional()
  languagePreference: string;

  @IsString()
  @IsOptional()
  subjectPreference: string;

  @IsString()
  @IsOptional()
  testLevel: string;

  @IsString()
  @IsOptional()
  questionPreference: string;

  @IsOptional()
  @Transform(({ value }) => value === 'true')
  @IsBoolean()
  isRandom?: boolean;

  @IsString()
  @IsOptional()
  timePreference: string;
}

export class UpdateLiveAnswerDto {
  @IsOptional()
  @IsString()
  userId: string;

  @IsString()
  quizId: string;

  @IsString()
  selectedAnswer: string;
}

export class SubmitLiveAnswerDto {
  @IsOptional()
  @IsString()
  userId?: string;

  @IsString()
  @IsNotEmpty()
  selectedAnswer: string;
}

export class SubmitLiveQuizDto {
  @IsString()
  userId: string;
}

export class CreateQuizCategoryDto {
  @IsString()
  testQuiz: string;

  @IsString()
  subject: string;
}

export class SubmitQuizResponseItemDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^[a-f\d]{24}$/i, { message: 'quizId must be a valid ObjectId' })
  quizId: string;

  @IsString()
  selectedAnswer: string;
}

export class SubmitQuizDto {
  @IsString()
  @IsNotEmpty()
  userId: string;

  @IsString()
  @IsNotEmpty()
  rewardType: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  quizTimeSeconds?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  quizTime?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  ad_bonuses?: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SubmitQuizResponseItemDto)
  responses: SubmitQuizResponseItemDto[];
}
