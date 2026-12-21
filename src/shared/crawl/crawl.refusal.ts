import { isBlockPage } from '../../custom/core/http';

/** Pages that ask the visitor to prove something. Recognised only to report them: they are never solved or retried. */

// Amazon's captcha and "continue shopping" pages carry an ordinary title, so isBlockPage alone misses them
const CHALLENGE_FORM = /\/errors(_page)?\/validateCaptcha|opfcaptcha/i;
const SMALL_PAGE = 50_000;

export function isRefusalPage(html: string): boolean {
  return isBlockPage(html) || (html.length < SMALL_PAGE && CHALLENGE_FORM.test(html));
}

/** /ap/signin (Amazon), /login, /account/sign-in … */
export function isLoginUrl(url: URL): boolean {
  return /(^|\/)(ap\/signin|sign[-_]?in|log[-_]?in)(\/|$)/i.test(url.pathname);
}
