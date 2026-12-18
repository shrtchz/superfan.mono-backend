export const TAGLINE_MAX_LENGTH = 60;
export const TAGLINE_SETTING_KEY = 'url_tagline';

export interface TaglineDto {
  text: string;
  previewImageUrl: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}
