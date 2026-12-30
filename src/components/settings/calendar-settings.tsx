'use client';

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { CalendarDays, Copy, Loader2, Users } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { SettingsPanelHead } from './settings-panel-head';

interface Connection {
  client_id: string;
  has_secret: boolean;
  connected_email: string | null;
  is_live: boolean;
  test_phones: string[];
}

const RESULTS = {
  connected: 'resultConnected',
  cancelled: 'resultCancelled',
  permissions: 'resultPermissions',
  failed: 'resultFailed',
} as const;

export function CalendarSettings() {
  const t = useTranslations('Settings.calendar');
  const { canEditSettings, profileLoading } = useAuth();
  // Set by the callback route when Google sends the person back.
  const result = useSearchParams().get('calendar') as keyof typeof RESULTS | null;

  const [saved, setSaved] = useState<Connection | null>(null);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [isLive, setIsLive] = useState(false);
  const [phones, setPhones] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch('/api/google-calendar').catch(() => null);
    const data = await res?.json().catch(() => null);
    if (!res?.ok || !data) {
      toast.error(data?.error ?? t('failed'));
      return;
    }
    setSaved(data);
    setClientId(data.client_id);
    setSecret('');
    setIsLive(data.is_live);
    setPhones(data.test_phones.join(', '));
  }, [t]);

  useEffect(() => {
    if (canEditSettings) void load();
  }, [canEditSettings, load]);

  /** Returns the response body, or null after telling the person it failed. */
  async function send(method: string, body?: unknown): Promise<{ url?: string } | null> {
    setBusy(true);
    try {
      const res = await fetch('/api/google-calendar', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json();
      if (res.ok) return data;
      toast.error(data.error ?? t('failed'));
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
    return null;
  }

  async function connect() {
    const data = await send('POST', { client_id: clientId, client_secret: secret });
    if (data?.url) window.location.assign(data.url);
  }

  async function saveAudience() {
    const test_phones = phones.split(',').map((p) => p.trim()).filter(Boolean);
    if (await send('PATCH', { is_live: isLive, test_phones })) {
      toast.success(t('saved'));
      await load();
    }
  }

  async function disconnect() {
    if (await send('DELETE')) {
      toast.success(t('disconnected'));
      await load();
    }
  }

  const head = <SettingsPanelHead title={t('title')} description={t('description')} />;
  if (!profileLoading && !canEditSettings) {
    return (
      <section>
        {head}
        <p className="text-sm text-muted-foreground">{t('adminOnly')}</p>
      </section>
    );
  }
  if (!saved) {
    return (
      <section>
        {head}
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      </section>
    );
  }

  const redirectUri = `${window.location.origin}/api/google-calendar/callback`;

  return (
    <section className="max-w-2xl space-y-6 animate-in fade-in-50 duration-200">
      {head}
      {result && RESULTS[result] && (
        <p
          role="status"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-foreground"
        >
          {t(RESULTS[result])}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-foreground">
            <CalendarDays className="size-4 text-primary" />
            {t('connection')}
          </CardTitle>
          <CardDescription>
            {saved.connected_email
              ? t('connectedTo', { email: saved.connected_email })
              : t('notConnected')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">{t('setupHint')}</p>
          <div className="space-y-2">
            <Label htmlFor="gcal-redirect">{t('redirectUri')}</Label>
            <div className="flex gap-2">
              <Input id="gcal-redirect" readOnly value={redirectUri} />
              <Button
                variant="outline"
                onClick={async () => {
                  await navigator.clipboard.writeText(redirectUri);
                  toast.success(t('copied'));
                }}
              >
                <Copy className="size-4" /> {t('copy')}
              </Button>
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="gcal-client-id">{t('clientId')}</Label>
            <Input
              id="gcal-client-id"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder="…apps.googleusercontent.com"
              autoComplete="off"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="gcal-secret">{t('clientSecret')}</Label>
            <Input
              id="gcal-secret"
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={saved.has_secret ? t('secretSaved') : ''}
              autoComplete="new-password"
            />
          </div>
          <p className="text-sm text-muted-foreground">{t('signInHint')}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={connect}
              disabled={busy || !clientId.trim() || (!secret.trim() && !saved.has_secret)}
            >
              {busy
                ? t('opening')
                : saved.connected_email
                  ? t('reconnect')
                  : t('signIn')}
            </Button>
            {saved.has_secret && (
              <Button variant="outline" onClick={disconnect} disabled={busy}>
                {t('disconnect')}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {saved.connected_email && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-foreground">
              <Users className="size-4 text-primary" />
              {t('audience')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <Label htmlFor="gcal-live">{t('liveLabel')}</Label>
                <p className="mt-1 text-sm text-muted-foreground">{t('liveHint')}</p>
              </div>
              <Switch id="gcal-live" checked={isLive} onCheckedChange={setIsLive} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="gcal-phones">{t('testPhones')}</Label>
              <Input
                id="gcal-phones"
                value={phones}
                onChange={(e) => setPhones(e.target.value)}
                placeholder="+919876543210"
              />
              <p className="text-xs text-muted-foreground">{t('testPhonesHint')}</p>
            </div>
            <Button onClick={saveAudience} disabled={busy}>
              {t('save')}
            </Button>
          </CardContent>
        </Card>
      )}
    </section>
  );
}
