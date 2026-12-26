import { prisma } from '../lib/prisma';
import { DEFAULT_LANGUAGE, isLanguage, resolveLanguage, type Language } from '../utils/language';

export async function companyDefaultLanguage(): Promise<Language> {
  const settings = await prisma.companySettings.findFirst({
    where: { slug: 'default' },
    select: { defaultLanguage: true },
  });
  return resolveLanguage(null, settings?.defaultLanguage);
}

/** The language a person reads: their own choice, otherwise the company's. Never throws. */
export async function readerLanguage(userId: string): Promise<Language> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { language: true } });
    return isLanguage(user?.language) ? user.language : await companyDefaultLanguage();
  } catch {
    return DEFAULT_LANGUAGE;
  }
}
