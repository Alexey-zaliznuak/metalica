import { ArrayMaxSize, IsArray, IsInt, IsString, Matches, MaxLength, Min, ValidateIf } from 'class-validator';

class SketchTargetDto {
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  targetStatusId: number | null;
}

export class SketchTemplateDto extends SketchTargetDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @Matches(/\S/, { each: true })
  @MaxLength(4000, { each: true })
  messages: string[];
}

export class SendSketchDto extends SketchTargetDto {
  @IsInt()
  @Min(0)
  sourceStatusId: number;

  @Matches(/^[a-f0-9]{64}$/)
  previewId: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(4000)
  message: string;
}
