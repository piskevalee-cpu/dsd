import { useState, type FormEvent } from 'react';
import { Eye, EyeOff, Lock, LogIn } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { Button } from '../components/ui';

export function LoginPage() {
  const { login } = useAuth();
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [attempts, setAttempts] = useState(0);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password) {
      setAttempts((n) => n + 1);
      return;
    }
    setSubmitting(true);
    try {
      await login(password);
    } catch {
      setPassword('');
      setAttempts((n) => n + 1);
      setSubmitting(false);
    }
  };

  const placeholder =
    attempts > 0 ? `wrong password! try again #${attempts}` : 'Password';

  return (
    // Phones: start near the top so the on-screen keyboard (autofocus opens
    // it immediately) never covers the form; centered again from sm up.
    <div className="scroll-pane flex min-h-dvh w-full flex-col items-center justify-start overflow-y-auto px-4 pt-[max(14dvh,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] font-semibold sm:justify-center sm:py-10 sm:pt-10">
      <div className="w-full max-w-sm animate-slide-up">
        <div className="mb-5 flex flex-col items-center gap-4 text-center sm:mb-7">
          <img src="/logo.png" alt="dsd" className="h-14 w-auto" />
          <h1 className="text-lg font-semibold text-[#ffffff]">Log in to dsd</h1>
        </div>

        <div className="card p-5 sm:p-7">
          <form onSubmit={onSubmit} className="space-y-4">
            <div className="relative">
              <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[#8c8c8c]" />
              <input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                className={`input pl-9 pr-11 font-semibold ${
                  attempts > 0 ? 'placeholder:text-[#e5484d] placeholder:text-xs' : ''
                }`}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                autoFocus
                enterKeyHint="go"
                placeholder={placeholder}
                aria-label="Password"
                disabled={submitting}
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-0 top-1/2 inline-flex size-11 -translate-y-1/2 items-center justify-center text-[#8c8c8c] hover:text-[#ffffff]"
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>

            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              className="w-full font-semibold max-sm:h-11 max-sm:text-sm"
              icon={submitting ? undefined : LogIn}
            >
              {submitting ? 'Logging in…' : 'Log in'}
            </Button>
          </form>
        </div>

        <p className="mt-5 px-2 text-center text-[11px] leading-relaxed font-semibold text-[#8c8c8c]">
          password is the one of the account dsd has been installed on.
        </p>
      </div>
    </div>
  );
}
