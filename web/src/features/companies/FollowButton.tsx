// Follow is separate from company navigation, with a stable native button.
import type { FollowControl } from './useFollows.ts';
import type { AskToSignIn } from '../../app/useSignedIn.ts';
import { useInterfaceLocale } from '../../i18n/LocaleProvider.tsx';
export function FollowButton({ companyId, name, follows, onSignIn, onUnfollow }: {
  companyId: string; name: string; follows?: FollowControl | undefined;
  /** Signed out, the button is shown and asks the reader to sign in. */
  onSignIn?: AskToSignIn | undefined;
  /** Called once the server has confirmed an unfollow. */
  onUnfollow?: ((companyId: string) => void) | undefined;
}) {
  const { t } = useInterfaceLocale();
  if (!follows?.available && !onSignIn) return null;
  const followed = !!follows?.available && follows.items.has(companyId);
  return <button type="button" className="follow-company button outline" aria-pressed={followed}
    aria-disabled={follows?.available ? follows.disabled : undefined} aria-busy={follows?.available ? follows.busy : undefined}
    aria-label={t(followed ? 'Unfollow {company}' : 'Follow {company}', { company: name })}
    onClick={() => {
      if (!follows?.available) { onSignIn?.('Follow companies and keep them in your edition.', { kind: 'follow', companyId, name }); return; }
      if (follows.disabled) return;
      void follows.change(companyId, !followed).then(confirmed => { if (followed && confirmed) onUnfollow?.(companyId); });
    }}><span aria-hidden="true">{followed ? '✓' : '+'}</span> {t(followed ? 'Following' : 'Follow')}</button>;
}
export function FollowNotice({ follows }: { follows?: FollowControl | undefined }) {
  const { t, notice } = useInterfaceLocale();
  return follows?.available && follows.error ? <p role="status" className="follow-notice">{notice(follows.error)}{' '}<button type="button" className="text-link" disabled={follows.busy} onClick={follows.retry}>{t('Reload follows')}</button></p> : null;
}
