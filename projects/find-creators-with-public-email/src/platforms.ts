export const PLATFORMS = ['instagram', 'tiktok', 'youtube'] as const;
export type Platform = (typeof PLATFORMS)[number];
export const isPlatform = (value: string): value is Platform => PLATFORMS.some((platform) => platform === value);
