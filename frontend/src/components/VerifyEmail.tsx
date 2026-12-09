import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import axios from '../utils/axiosConfig';
import V2AuthBrand from '../v2/components/V2AuthBrand';
import V2AuthNotice from '../v2/components/V2AuthNotice';
import { markInviteJoined } from '../v2/utils/guestAskHint';
import { useAuth } from '../context/AuthContext';

// The link in the verification email lands here (/verify-email?token=…, sent
// on to /v2/verify-email). This was the last navy MUI card on the auth routes;
// it is now the d215 auth card: one "verifying" line, then the server's own
// answer in the notice row. A verified address goes on with the filled key; a
// failure's way out is a plain key, since signing in is not the next step.

interface Result {
  ok: boolean;
  message?: string;
  // F577: the pod this address was invited to, joined when the link was clicked.
  podId?: string;
}

const POD_ID = /^[a-f0-9]{24}$/;

const VerifyEmail: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // Sign-up signs the visitor in, so the link is often opened in a session
  // that's already live: that visitor goes on to the app, not to sign in.
  const { isAuthenticated } = useAuth();
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token');
  const [result, setResult] = useState<Result | null>(null);
  // A token is spent by its first use, so it is sent once: not again when the
  // language changes, and not twice under StrictMode's double effect.
  const sent = useRef<string | null>(null);

  useEffect(() => {
    if (!token) {
      setResult({ ok: false });
      return;
    }
    if (sent.current === token) return;
    sent.current = token;
    axios
      .get<{ message?: string; podId?: string; joined?: boolean }>(`/api/auth/verify-email?token=${encodeURIComponent(token)}`)
      .then((res) => {
        const podId = POD_ID.test(String(res.data?.podId || '')) ? res.data?.podId : undefined;
        // F781: a verify that added them to the invited pod is a join, so the
        // pod shows its one-time hint to ask someone's agent. One that found
        // them already a member isn't.
        if (podId && res.data?.joined === true) markInviteJoined(podId);
        setResult({ ok: true, message: res.data?.message, podId });
      })
      .catch((err: unknown) => {
        const e = err as { response?: { data?: { error?: string } } };
        setResult({ ok: false, message: e.response?.data?.error });
      });
  }, [token]);

  // Signing up from a pod invite joins that pod here, so the way on leads there.
  const destination = (r: Result): string => {
    const home = r.podId ? `/v2/pods/${r.podId}` : '/v2';
    if (r.ok && isAuthenticated) return home;
    return r.ok && r.podId ? `/v2/login?next=${encodeURIComponent(home)}` : '/v2/login';
  };

  return (
    <div className="v2-login">
      <div className="v2-login__card v2-login__card--stack">
        <V2AuthBrand />
        {/* Once it worked, the heading says so: "Verify your email" above a
            success line read as a step still to do. */}
        <h1 className="v2-login__title">{t(result?.ok ? 'auth.verify.titleDone' : 'auth.verify.title')}</h1>
        {!result ? (
          <p className="v2-login__subtitle">{t('auth.verify.verifying')}</p>
        ) : (
          <>
            <V2AuthNotice kind={result.ok ? 'status' : 'alert'}>
              {/* Success reads in the page's language; a failure keeps the server's reason. */}
              {result.ok ? t('auth.verify.verified') : (result.message || t('auth.verify.errors.failed'))}
            </V2AuthNotice>
            <button
              type="button"
              className={result.ok ? 'v2-login__submit' : 'v2-login__submit v2-login__submit--ghost'}
              onClick={() => navigate(destination(result))}
            >
              {t(result.ok && isAuthenticated ? 'auth.verify.continue' : 'auth.verify.goToSignIn')}
            </button>
          </>
        )}
      </div>
    </div>
  );
};

export default VerifyEmail;
