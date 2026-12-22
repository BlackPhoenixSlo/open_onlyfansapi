import type { ConnectSessionPreview } from '@api/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { CheckCircle2, LoaderCircle } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { canvasToFrame, isOtpCode, otpInput, type Frame } from '@/features/accounts/BrowserLoginDialog';
import { RETRY_AFTER_MS, RETRY_LABEL, retryKey, retryMode, type RetryMode } from '@/features/accounts/browser-login-retry';
import {
  ApiError,
  cancelConnectLogin,
  connectLoginJobQuery,
  connectLoginStreamUrl,
  connectSessionPreviewQuery,
  retryConnectLogin,
  sendConnectLoginInput,
  startConnectLogin,
  submitConnectLoginOtp,
} from '@/lib/api';

export const Route = createFileRoute('/connect/$token')({ component: HostedConnectPage });

type Started = { jobId: string; streamToken: string };
type DoneInfo = { accountId: number | null; username: string | null };

const CHALLENGE_LABEL: Record<string, string> = {
  cloudflare: 'Cloudflare check',
  turnstile: 'Cloudflare Turnstile',
  recaptcha: 'reCAPTCHA',
  hcaptcha: 'hCaptcha',
  geetest: 'GeeTest',
};

const STATE_TEXT: Record<string, string> = {
  starting: 'Starting the remote browser (about 10 to 20 seconds)…',
  typing: 'Signing in on OnlyFans…',
  challenge: 'OnlyFans is showing a verification check. Solve it in the live view.',
  otp: 'OnlyFans is asking for the 2FA code. Enter it below (or in the live view).',
  capturing: 'Signed in. Saving the session…',
};

function buildRedirectUrl(base: string, info: { sessionId: string; externalId: string | null; accountId: number | null; username: string | null }): string {
  const url = new URL(base);
  url.searchParams.set('session_id', info.sessionId);
  if (info.externalId) url.searchParams.set('external_id', info.externalId);
  if (info.accountId !== null) url.searchParams.set('account_id', String(info.accountId));
  if (info.username) url.searchParams.set('username', info.username);
  return url.toString();
}

function postToParent(payload: Record<string, unknown>) {
  if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
    window.parent.postMessage(payload, '*');
  }
}

/** Standalone or iframe-embeddable creator login page, authenticated by the single-use connect token in the URL. */
function HostedConnectPage() {
  const { token } = Route.useParams();
  const preview = useQuery(connectSessionPreviewQuery(token));
  const [started, setStarted] = useState<Started | null>(null);
  const [done, setDone] = useState<DoneInfo | null>(null);

  const session = preview.data;
  const completed: DoneInfo | null =
    done ?? (session?.status === 'connected' ? { accountId: session.accountId, username: session.username } : null);

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-4">
      <Card className="w-full max-w-xl">
        {preview.isPending ? (
          <CardHeader>
            <CardTitle>Connect OnlyFans</CardTitle>
            <CardDescription>Checking the connect link…</CardDescription>
          </CardHeader>
        ) : preview.isError ? (
          <CardHeader>
            <CardTitle>Link unavailable</CardTitle>
            <CardDescription>{preview.error.message}</CardDescription>
          </CardHeader>
        ) : completed && session ? (
          <CompletedView session={session} done={completed} />
        ) : session && session.status !== 'pending' ? (
          <CardHeader>
            <CardTitle>{session.status === 'expired' ? 'Link expired' : 'Link revoked'}</CardTitle>
            <CardDescription>
              {session.status === 'expired'
                ? 'This connect link has expired. Ask your agency or CRM for a new link.'
                : 'This connect link is no longer active. Ask your agency or CRM for a new link.'}
            </CardDescription>
          </CardHeader>
        ) : session && started ? (
          <HostedLiveLogin
            token={token}
            session={session}
            jobId={started.jobId}
            streamToken={started.streamToken}
            onDone={(info) => {
              setDone(info);
              setStarted(null);
            }}
            onReset={() => setStarted(null)}
          />
        ) : session ? (
          <HostedStartForm token={token} session={session} onStarted={setStarted} />
        ) : null}
      </Card>
    </div>
  );
}

function CompletedView({ session, done }: { session: ConnectSessionPreview; done: DoneInfo }) {
  const redirectTarget = session.redirectUrl
    ? buildRedirectUrl(session.redirectUrl, {
        sessionId: session.id,
        externalId: session.externalId,
        accountId: done.accountId,
        username: done.username,
      })
    : null;

  useEffect(() => {
    postToParent({
      type: 'ofapi:connect:done',
      sessionId: session.id,
      externalId: session.externalId,
      accountId: done.accountId,
      username: done.username,
    });
    if (redirectTarget && window.parent === window) {
      const t = setTimeout(() => {
        window.location.assign(redirectTarget);
      }, 1200);
      return () => clearTimeout(t);
    }
  }, [session.id, session.externalId, done.accountId, done.username, redirectTarget]);

  return (
    <>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CheckCircle2 className="size-5 text-emerald-600" />
          <CardTitle>Account connected</CardTitle>
        </div>
        <CardDescription>
          {done.username ? `@${done.username} is now connected to ${session.workspace.name}.` : `Connected to ${session.workspace.name}.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {redirectTarget ? (
          <Button asChild className="w-full sm:w-auto">
            <a href={redirectTarget} target="_top" rel="noopener noreferrer">
              Continue
            </a>
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">You can close this window and return to your app.</p>
        )}
      </CardContent>
    </>
  );
}

function HostedStartForm({
  token,
  session,
  onStarted,
}: {
  token: string;
  session: ConnectSessionPreview;
  onStarted: (s: Started) => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [proxy, setProxy] = useState('');
  const needsProxyInput = session.backend === 'local' && !session.hasProxy;

  const start = useMutation({
    mutationFn: () =>
      startConnectLogin(token, {
        email: email.trim(),
        password,
        ...(needsProxyInput && proxy.trim() ? { proxy: proxy.trim() } : {}),
      }),
    gcTime: 0,
    onSuccess: (job) => onStarted({ jobId: job.jobId, streamToken: job.streamToken }),
  });
  const error = start.error instanceof ApiError ? start.error : null;

  return (
    <>
      <CardHeader>
        <CardTitle>Connect your OnlyFans account</CardTitle>
        <CardDescription>
          Sign in to connect your account to <span className="font-medium text-foreground">{session.workspace.name}</span>. Your password is sent once to start the login and never stored.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (email.trim() && password) start.mutate();
          }}
          className="space-y-4"
        >
          <div className="space-y-2">
            <Label htmlFor="hc-email">OnlyFans email</Label>
            <Input
              id="hc-email"
              type="email"
              inputMode="email"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="off"
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="hc-password">OnlyFans password</Label>
            <Input
              id="hc-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              required
            />
          </div>
          {needsProxyInput && (
            <div className="space-y-2">
              <Label htmlFor="hc-proxy">Proxy (optional)</Label>
              <Input
                id="hc-proxy"
                value={proxy}
                onChange={(e) => setProxy(e.target.value)}
                placeholder="host:port:user:pass or scheme://user:pass@host:port"
                className="font-mono"
                spellCheck={false}
                autoComplete="off"
              />
            </div>
          )}
          {start.error && (
            <p role="alert" className="text-sm text-destructive">
              {error?.message ?? 'Could not start the login'}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={start.isPending || !email.trim() || !password}>
            {start.isPending && <LoaderCircle className="animate-spin" />}
            {start.isPending ? 'Starting browser…' : 'Continue'}
          </Button>
        </form>
      </CardContent>
    </>
  );
}

function HostedLiveLogin({
  token,
  session,
  jobId,
  streamToken,
  onDone,
  onReset,
}: {
  token: string;
  session: ConnectSessionPreview;
  jobId: string;
  streamToken: string;
  onDone: (info: DoneInfo) => void;
  onReset: () => void;
}) {
  const queryClient = useQueryClient();
  const job = useQuery(connectLoginJobQuery(token, jobId));
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameRef = useRef<Frame | null>(null);

  useEffect(() => {
    const source = new EventSource(connectLoginStreamUrl(token, jobId, streamToken));
    source.onmessage = (ev) => {
      let data: { frame?: Frame | null };
      try {
        data = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!data.frame) return;
      frameRef.current = data.frame;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const img = new Image();
      img.onload = () => {
        canvas.width = data.frame!.w;
        canvas.height = data.frame!.h;
        canvas.getContext('2d')?.drawImage(img, 0, 0);
      };
      img.src = `data:image/png;base64,${data.frame.png}`;
    };
    return () => source.close();
  }, [token, jobId, streamToken]);

  const state = job.data?.state;
  useEffect(() => {
    if (state === 'done') {
      onDone({ accountId: job.data?.accountId ?? null, username: job.data?.username ?? null });
    } else if (state === 'error') {
      postToParent({
        type: 'ofapi:connect:error',
        sessionId: session.id,
        externalId: session.externalId,
        error: job.data?.error ?? 'The login failed',
      });
    }
  }, [state, job.data?.accountId, job.data?.username, job.data?.error, session.id, session.externalId, onDone]);

  const sendInput = useMutation({
    mutationFn: (body: Parameters<typeof sendConnectLoginInput>[2]) => sendConnectLoginInput(token, jobId, body),
  });

  const onCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const frame = frameRef.current;
    const canvas = canvasRef.current;
    if (!frame || !canvas) return;
    const { x, y } = canvasToFrame(e.clientX, e.clientY, canvas.getBoundingClientRect(), frame.w, frame.h);
    sendInput.mutate({ type: 'click', x, y });
  };

  const challenge = job.data?.challenge;
  const terminal = state === 'done' || state === 'error' || state === 'cancelled';
  const liveViewUrl = terminal ? null : job.data?.liveViewUrl;

  const mode = retryMode(state, job.data?.message);
  const stuckKey = retryKey(jobId, state, job.data?.message);
  const [elapsedKey, setElapsedKey] = useState<string | null>(null);
  const retry = useMutation({
    mutationFn: (m: RetryMode) => retryConnectLogin(token, jobId, m),
    onSuccess: (snap) => queryClient.setQueryData(connectLoginJobQuery(token, jobId).queryKey, snap),
  });
  const resetRetry = retry.reset;
  useEffect(() => {
    resetRetry();
    if (!stuckKey) return;
    const t = setTimeout(() => setElapsedKey(stuckKey), RETRY_AFTER_MS);
    return () => clearTimeout(t);
  }, [stuckKey, resetRetry]);

  const stop = () => {
    if (!terminal) cancelConnectLogin(token, jobId).catch(() => undefined);
    onReset();
  };

  return (
    <>
      <CardHeader>
        <CardTitle>{liveViewUrl ? 'Complete sign-in' : 'Signing in…'}</CardTitle>
        <CardDescription role="status">
          {(liveViewUrl && state && STATE_TEXT[state]) || job.data?.message || state || 'Starting'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {mode && stuckKey !== null && elapsedKey === stuckKey && (
          <div className="space-y-1">
            <Button type="button" variant="secondary" className="w-full sm:w-auto" onClick={() => retry.mutate(mode)} disabled={retry.isPending}>
              {retry.isPending ? 'Working…' : RETRY_LABEL[mode]}
            </Button>
            {retry.error && (
              <p role="alert" className="text-sm text-destructive">
                {retry.error.message}
              </p>
            )}
          </div>
        )}

        {state === 'otp' && (
          <HostedOtpForm
            key={jobId}
            token={token}
            jobId={jobId}
            checking={job.data?.otpChecking ?? false}
            rejected={job.data?.otpError ?? null}
          />
        )}

        {liveViewUrl && (
          <div className="space-y-2">
            <Button asChild className="w-full sm:w-auto">
              <a href={liveViewUrl} target="_blank" rel="noopener noreferrer">
                Open live view full screen ↗
              </a>
            </Button>
            <iframe
              title="Browserbase live view"
              src={liveViewUrl}
              sandbox="allow-same-origin allow-scripts"
              allow="clipboard-read; clipboard-write"
              className="block aspect-[16/10] w-full max-w-full rounded-md border bg-muted"
            />
            <p className="text-xs text-muted-foreground">
              After solving it full screen, come back to this tab: the login finishes here.
            </p>
          </div>
        )}

        {state === 'challenge' && !liveViewUrl && (
          <div className="space-y-2">
            <p className="text-sm font-medium">{CHALLENGE_LABEL[challenge?.kind ?? ''] ?? 'Verification'} — solve it below</p>
            <canvas ref={canvasRef} onClick={onCanvasClick} className="w-full cursor-pointer rounded border" />
          </div>
        )}

        {state === 'error' && <p role="alert" className="text-sm text-destructive">{job.data?.error ?? 'The login failed'}</p>}

        <div className="flex justify-end">
          <Button type="button" variant="outline" onClick={stop}>
            {terminal ? 'Try again' : 'Cancel'}
          </Button>
        </div>
      </CardContent>
    </>
  );
}

function HostedOtpForm({
  token,
  jobId,
  checking,
  rejected,
}: {
  token: string;
  jobId: string;
  checking: boolean;
  rejected: string | null;
}) {
  const queryClient = useQueryClient();
  const [code, setCode] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const send = useMutation({
    mutationFn: (c: string) => submitConnectLoginOtp(token, jobId, c),
    onSuccess: async (job, sent) => {
      setCode((cur) => (cur === sent ? '' : cur));
      const { queryKey } = connectLoginJobQuery(token, jobId);
      await queryClient.cancelQueries({ queryKey });
      const cached = queryClient.getQueryData(queryKey);
      if (!cached || cached.state === 'otp') queryClient.setQueryData(queryKey, job);
    },
  });
  const locked = send.isPending || checking;
  const { reset } = send;
  useEffect(() => reset(), [checking, rejected, reset]);
  useEffect(() => {
    if (!locked) input.current?.focus();
  }, [locked]);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (isOtpCode(code) && !locked) send.mutate(code);
      }}
      className="space-y-2"
    >
      <Label htmlFor="hc-otp">2FA code</Label>
      <div className="flex gap-2">
        <Input
          id="hc-otp"
          ref={input}
          value={code}
          onChange={(e) => setCode(otpInput(e.target.value))}
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]*"
          placeholder="123456"
          autoFocus
          disabled={locked}
          className="max-w-40 font-mono"
        />
        <Button type="submit" disabled={!isOtpCode(code) || locked}>
          {send.isPending ? 'Sending…' : 'Submit code'}
        </Button>
      </div>
      {checking && <p className="text-xs text-muted-foreground">Checking the code with OnlyFans…</p>}
      {!checking && rejected && (
        <p role="alert" className="text-sm text-destructive first-letter:uppercase">
          {rejected}
        </p>
      )}
      {send.error && (
        <p role="alert" className="text-sm text-destructive">
          Couldn't send the code: {send.error.message}
        </p>
      )}
    </form>
  );
}
