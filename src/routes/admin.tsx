import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Fragment, useEffect, useState } from "react";
import { useAuth } from "@/auth/AuthProvider";
import { supabase } from "@/integrations/supabase/client";
import {
  listSubscriptions,
  grantBplus,
  revokeBplus,
  listUsers,
  adminCreateUser,
  setAdminRole,
  setFoundingMember,
  getAdminBplusConfig,
  updateBplusConfig,
  getShareStats,
  listPendingShareClaims,
  reviewShareClaim,
  deleteUserAccount,
  allocateRandomGift,
} from "@/lib/rpc/admin.functions";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { Loader2, ShieldCheck, ShieldOff, Crown, Trash2, Plus } from "lucide-react";
import { BulletinsAdminTab } from "@/components/admin/BulletinsAdminTab";
import { PushAdminTab } from "@/components/admin/PushAdminTab";
import { BmartAdminTab } from "@/components/admin/BmartAdminTab";
import { VideosAdminTab } from "@/components/admin/VideosAdminTab";
import { giftUserCurrency } from "@/lib/rpc/bmart.functions";
import { adminAssignSponsor } from "@/lib/rpc/referrals.functions";
import { BimbucksIcon, BimbitsIcon } from "@/components/wallet/CurrencyIcons";

export const Route = createFileRoute("/admin")({
  head: () => {
    const title = "Admin — Bimyah!";
    const description = "Internal Bimyah! admin console for managing users, subscriptions, and Bimyah!+ entitlements.";
    const url = "https://playbimyah.com/admin";
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:url", content: url },
        { name: "robots", content: "noindex, nofollow" },
      ],
      links: [{ rel: "canonical", href: url }],
    };
  },
  component: AdminPage,
});

function fmtCents(c: number) {
  return `$${(c / 100).toFixed(2)}`;
}

function AdminPage() {
  // Admin status is the server role check from AuthProvider; no
  // admin identity is hardcoded in the client bundle (audit
  // 2026-12-18 #114).
  const { user, loading, isAdmin, adminChecked } = useAuth();
  const navigate = useNavigate();
  const checking = loading || !adminChecked;

  useEffect(() => {
    if (loading) return;
    if (!user) {
      navigate({ to: "/auth" });
    }
  }, [user, loading, navigate]);

  if (loading || checking) {
    return (
      <div className="admin-scope flex min-h-screen items-center justify-center [background:var(--gradient-bg)]">
        <Loader2 className="h-6 w-6 animate-spin text-white/70" />
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <div className="admin-scope flex min-h-screen flex-col items-center justify-center gap-4 px-4 text-white [background:var(--gradient-bg)]">
        <ShieldOff className="h-12 w-12 text-white/60" />
        <h1 className="font-display text-2xl font-black uppercase tracking-widest">Forbidden</h1>
        <p className="text-sm text-white/60">You don't have admin access.</p>
        <Link to="/" className="text-sm underline">
          Go home
        </Link>
      </div>
    );
  }

  return (
    <div className="admin-scope min-h-screen text-white [background:var(--gradient-bg)]">
      <header className="sticky top-0 z-40 border-b border-white/10 bg-black/45 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-[var(--gold)]" />
            <h1 className="font-display text-lg font-black uppercase tracking-widest">Bimyah! Admin</h1>
          </div>
          <Link
            to="/"
            className="rounded-full border border-white/20 bg-black/30 px-3 py-1 text-xs uppercase tracking-widest text-white/80 transition hover:bg-black/50 hover:text-white"
          >
            Back to app
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6">
        <Tabs defaultValue="overview" className="w-full lg:flex lg:items-start lg:gap-5">
          <TabsList className="sticky top-[57px] z-30 flex h-auto w-full flex-wrap justify-start gap-1 rounded-xl border border-white/10 bg-black/45 p-1.5 shadow-sm backdrop-blur lg:top-[76px] lg:w-52 lg:shrink-0 lg:flex-col lg:flex-nowrap lg:items-stretch">
            <TabsTrigger value="overview" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Overview</TabsTrigger>
            <TabsTrigger value="subs" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Subscriptions</TabsTrigger>
            <TabsTrigger value="users" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Users</TabsTrigger>
            <TabsTrigger value="gifts" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Gifts</TabsTrigger>
            <TabsTrigger value="shares" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Shares</TabsTrigger>
            <TabsTrigger value="bulletins" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Bulletins</TabsTrigger>
            <TabsTrigger value="push" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Push</TabsTrigger>
            <TabsTrigger value="bmart" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Bmart</TabsTrigger>
            <TabsTrigger value="videos" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Videos</TabsTrigger>
            <TabsTrigger value="config" className="rounded-lg text-white/65 data-[state=active]:bg-[image:var(--gradient-mint)] data-[state=active]:text-white data-[state=active]:shadow lg:justify-start lg:px-3">Config</TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className="mt-6">
            <OverviewTab />
          </TabsContent>
          <TabsContent value="subs" className="mt-6">
            <SubscriptionsTab />
          </TabsContent>
          <TabsContent value="users" className="mt-6">
            <UsersTab />
          </TabsContent>
          <TabsContent value="gifts" className="mt-6">
            <GiftsTab />
          </TabsContent>
          <TabsContent value="shares" className="mt-6">
            <SharesTab />
          </TabsContent>
          <TabsContent value="bulletins" className="mt-6">
            <BulletinsAdminTab />
          </TabsContent>
          <TabsContent value="push" className="mt-6">
            <PushAdminTab />
          </TabsContent>
          <TabsContent value="bmart" className="mt-6">
            <BmartAdminTab />
          </TabsContent>
          <TabsContent value="videos" className="mt-6">
            <VideosAdminTab />
          </TabsContent>
          <TabsContent value="config" className="mt-6">
            <ConfigTab />
          </TabsContent>
        </Tabs>
      </main>
    </div>
  );
}

// ---------- Overview ----------
type Overview = {
  total_users: number;
  active_subs: number;
  founding_members: number;
  lifetime_quota: number;
  lifetime_sold: number;
  lifetime_remaining: number;
  revenue_cents_30d: number;
  payments_30d: number;
  games_total: number;
  games_in_lobby: number;
};
function OverviewTab() {
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    void (async () => {
      try {
        // Client-side queries; RLS "Admins can view all" policies allow admin reads.
        const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        const [
          profilesCount,
          activeSubsCount,
          cfgRow,
          revenue30,
          gamesCount,
          lobbyCount,
          foundingCount,
          lifetimeRows,
          adminRoleRows,
        ] = await Promise.all([
          supabase.from("profiles").select("id", { count: "exact", head: true }),
          supabase.from("subscriptions").select("id", { count: "exact", head: true }).eq("status", "active"),
          supabase.from("bplus_config").select("lifetime_quota, lifetime_sold").eq("id", 1).single(),
          supabase.from("payments").select("amount_cents").eq("status", "completed").gte("created_at", since30),
          supabase.from("games").select("id", { count: "exact", head: true }),
          supabase.from("games").select("id", { count: "exact", head: true }).eq("status", "lobby"),
          supabase.from("founding_members").select("user_id", { count: "exact", head: true }),
          supabase.from("subscriptions").select("user_id").eq("plan", "lifetime").eq("status", "active"),
          supabase.from("user_roles").select("user_id").eq("role", "admin"),
        ]);
        const revenueCents30 = (revenue30.data ?? []).reduce((sum, row) => sum + (row.amount_cents ?? 0), 0);
        // Live lifetime-sold: real active lifetime subs, admin comps excluded.
        const liveSold = (() => {
          const rows = (lifetimeRows as { data: { user_id: string }[] | null }).data;
          if (!rows) return cfgRow.data?.lifetime_sold ?? 0;
          const adminIds = new Set((((adminRoleRows as { data: { user_id: string }[] | null }).data) ?? []).map((r) => r.user_id));
          return rows.filter((r) => !adminIds.has(r.user_id)).length;
        })();
        setData({
          total_users: profilesCount.count ?? 0,
          active_subs: activeSubsCount.count ?? 0,
          founding_members: foundingCount.count ?? 0,
          lifetime_quota: cfgRow.data?.lifetime_quota ?? 0,
          lifetime_sold: liveSold,
          lifetime_remaining: Math.max((cfgRow.data?.lifetime_quota ?? 0) - liveSold, 0),
          revenue_cents_30d: revenueCents30,
          payments_30d: (revenue30.data ?? []).length,
          games_total: gamesCount.count ?? 0,
          games_in_lobby: lobbyCount.count ?? 0,
        });
      } catch (e) {
        toast.error(String((e as Error)?.message ?? e));
      } finally {
        setLoading(false);
      }
    })();
  }, []);
  if (loading) return <Loader2 className="h-5 w-5 animate-spin" />;
  if (!data) return null;
  const stats: { label: string; value: string }[] = [
    { label: "Total users", value: String(data.total_users) },
    { label: "Active Bimyah!+", value: String(data.active_subs) },
    { label: "Founding members", value: String(data.founding_members) },
    { label: "Lifetime sold", value: `${data.lifetime_sold} / ${data.lifetime_quota}` },
    { label: "Lifetime remaining", value: String(data.lifetime_remaining) },
    { label: "Revenue (30d)", value: fmtCents(data.revenue_cents_30d) },
    { label: "Payments (30d)", value: String(data.payments_30d) },
    { label: "Games (lobby / total)", value: `${data.games_in_lobby} / ${data.games_total}` },
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      {stats.map((s) => (
        <Card key={s.label} className="admin-stat p-4">
          <div className="text-xs uppercase tracking-wide text-muted-foreground">{s.label}</div>
          <div className="mt-1 text-2xl font-semibold">{s.value}</div>
        </Card>
      ))}
    </div>
  );
}

// ---------- Subscriptions ----------
type SubRow = {
  id: string;
  user_id: string;
  plan: string;
  status: string;
  source: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean | null;
  created_at: string;
  display_name: string;
};
function SubscriptionsTab() {
  const [rows, setRows] = useState<SubRow[]>([]);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"all" | "active" | "cancelled">("all");
  const [loading, setLoading] = useState(false);
  const [grantOpen, setGrantOpen] = useState(false);

  async function refresh() {
    setLoading(true);
    try {
      // Client-side; RLS "Admins can view all" policies allow admin reads.
      let q = supabase
        .from("subscriptions")
        .select("id, user_id, plan, status, source, current_period_end, cancel_at_period_end, created_at")
        .order("created_at", { ascending: false })
        .limit(100);
      if (status !== "all") q = q.eq("status", status);
      const { data: subs, error } = await q;
      if (error) throw new Error(error.message);
      const ids = Array.from(new Set((subs ?? []).map((s) => s.user_id)));
      const profilesById = new Map<string, string>();
      if (ids.length) {
        const { data: profs } = await supabase.from("profiles").select("id, display_name").in("id", ids);
        for (const p of profs ?? []) profilesById.set(p.id, p.display_name);
      }
      const enriched = (subs ?? []).map((s) => ({
        ...s,
        display_name: profilesById.get(s.user_id) ?? "(unknown)",
      }));
      const term = search.trim().toLowerCase();
      const filtered = term
        ? enriched.filter((r) => r.display_name.toLowerCase().includes(term) || r.user_id.toLowerCase().includes(term))
        : enriched;
      setRows(filtered);
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  async function handleRevoke(id: string) {
    if (!confirm("Revoke this subscription?")) return;
    try {
      // Server function (audit 2026-12-25 #56): writes the
      // revoked_at tombstone, cleans founding status, releases
      // the lifetime slot, and fails on zero rows changed.
      await revokeBplus({ data: { subscription_id: id } });
      toast.success("Revoked");
      await refresh();
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          placeholder="Search name or user id"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void refresh()}
          className="max-w-xs"
        />
        <Select value={status} onValueChange={(v) => setStatus(v as typeof status)}>
          <SelectTrigger className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            <SelectItem value="active">Active</SelectItem>
            <SelectItem value="cancelled">Cancelled</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="outline" onClick={() => void refresh()} disabled={loading}>
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Refresh"}
        </Button>
        <div className="flex-1" />
        <Button onClick={() => setGrantOpen((v) => !v)}>
          <Plus className="mr-1 h-4 w-4" /> Grant Bimyah!+
        </Button>
      </div>

      {grantOpen && (
        <GrantBplusForm
          onDone={async () => {
            setGrantOpen(false);
            await refresh();
          }}
        />
      )}

      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="p-2">User</th>
              <th className="p-2">Plan</th>
              <th className="p-2">Status</th>
              <th className="p-2">Source</th>
              <th className="p-2">Period end</th>
              <th className="p-2">Created</th>
              <th className="p-2"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t">
                <td className="p-2">
                  <div className="font-medium">{r.display_name}</div>
                  <div className="text-xs text-muted-foreground font-mono">
                    {r.user_id.slice(0, 8)}…
                  </div>
                </td>
                <td className="p-2">{r.plan}</td>
                <td className="p-2">
                  <Badge variant={r.status === "active" ? "default" : "secondary"}>
                    {r.status}
                  </Badge>
                </td>
                <td className="p-2 text-xs">{r.source}</td>
                <td className="p-2 text-xs">
                  {r.current_period_end ? new Date(r.current_period_end).toLocaleDateString() : "—"}
                </td>
                <td className="p-2 text-xs">{new Date(r.created_at).toLocaleDateString()}</td>
                <td className="p-2 text-right">
                  {r.status === "active" && (
                    <Button size="sm" variant="ghost" onClick={() => void handleRevoke(r.id)}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </td>
              </tr>
            ))}
            {!rows.length && !loading && (
              <tr>
                <td colSpan={7} className="p-6 text-center text-muted-foreground text-sm">
                  No subscriptions
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

function GrantBplusForm({ onDone }: { onDone: () => void | Promise<void> }) {
  const [userId, setUserId] = useState("");
  const [plan, setPlan] = useState<"lifetime" | "monthly" | "annual">("lifetime");
  const [busy, setBusy] = useState(false);
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex-1 min-w-64">
          <label className="text-xs uppercase tracking-wide text-muted-foreground">
            User ID (uuid)
          </label>
          <Input
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
            placeholder="00000000-0000-..."
          />
        </div>
        <div>
          <label className="text-xs uppercase tracking-wide text-muted-foreground">Plan</label>
          <Select value={plan} onValueChange={(v) => setPlan(v as typeof plan)}>
            <SelectTrigger className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="lifetime">Lifetime</SelectItem>
              <SelectItem value="monthly">Monthly</SelectItem>
              <SelectItem value="annual">Annual</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <Button
          disabled={busy || !userId}
          onClick={async () => {
            setBusy(true);
            try {
              await grantBplus({ data: { user_id: userId, plan } });
              toast.success("Granted");
              setUserId("");
              await onDone();
            } catch (e: unknown) {
              toast.error(String((e as Error)?.message ?? e));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Grant"}
        </Button>
      </div>
    </Card>
  );
}

// ---------- Users ----------
type UserRow = {
  id: string;
  display_name: string;
  avatar_url: string | null;
  created_at: string;
  email: string | null;
  roles: string[];
  active_plan: string | null;
  founding_member: boolean;
  sponsor: string | null;
};
function CreateAccountCard({ onCreated }: { onCreated: () => void }) {
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [creating, setCreating] = useState(false);

  async function create() {
    if (!email.trim() || !displayName.trim() || !password) {
      toast.error("Email, display name and password are all required.");
      return;
    }
    setCreating(true);
    try {
      const res = await adminCreateUser({
        data: {
          email: email.trim(),
          display_name: displayName.trim(),
          password,
        },
      });
      toast.success(`Account created: ${res.display_name} (${res.email}). It can sign in right away.`);
      setEmail("");
      setDisplayName("");
      setPassword("");
      onCreated();
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setCreating(false);
    }
  }

  return (
    <Card className="space-y-3 p-4">
      <div className="font-display text-sm font-black uppercase tracking-widest">
        Create account
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-[220px] flex-1">
          <label className="mb-1 block text-xs text-muted-foreground">Email</label>
          <Input
            type="email"
            placeholder="player@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="min-w-[140px]">
          <label className="mb-1 block text-xs text-muted-foreground">Display name</label>
          <Input
            placeholder="Display name"
            maxLength={14}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
          />
        </div>
        <div className="min-w-[160px]">
          <label className="mb-1 block text-xs text-muted-foreground">Password</label>
          <Input
            type="password"
            autoComplete="new-password"
            placeholder="Password (min 6 chars)"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        <Button onClick={() => void create()} disabled={creating}>
          {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create account"}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        The account is confirmed instantly, no email confirmation needed, so it can sign in
        right away. Handy for test accounts.
      </p>
    </Card>
  );
}

function UsersTab() {
  const { user: me } = useAuth();
  const [rows, setRows] = useState<UserRow[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<UserRow | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [deleting, setDeleting] = useState(false);

  async function refresh() {
    setLoading(true);
    try {
      // Server-side listUsers: emails live in auth.users and only the
      // service-role server function can read them. The old client-side
      // version hardcoded email: null, so this menu never showed emails
      // (and sponsor was hardcoded null too, so everyone showed "Assign").
      const { rows: serverRows } = await listUsers({
        data: { search: search.trim() || undefined, limit: 100 },
      });
      setRows(serverRows as UserRow[]);
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function toggleAdmin(u: UserRow) {
    const isAdmin = u.roles.includes("admin");
    if (
      !confirm(
        isAdmin ? `Demote ${u.display_name} from admin?` : `Promote ${u.display_name} to admin?`,
      )
    )
      return;
    try {
      // Server function (audit 2026-12-25 #4): promotion records
      // grant attribution and demotion sweeps derived admins.
      // Direct user_roles writes bypassed both.
      await setAdminRole({ data: { user_id: u.id, make_admin: !isAdmin } });
      toast.success(isAdmin ? "Demoted" : "Promoted");
      await refresh();
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    }
  }
  async function toggleFounder(u: UserRow) {
    try {
      await setFoundingMember({ data: { user_id: u.id, grant: !u.founding_member } });
      toast.success(u.founding_member ? "Removed founding badge" : "Granted founding badge");
      await refresh();
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    }
  }

  async function handleGrantBplus(u: UserRow) {
    if (u.active_plan) {
      if (!confirm(`Revoke Bimyah!+ from ${u.display_name}?`)) return;
      try {
        // Find their active sub
        const { rows } = await listSubscriptions({
          data: { search: u.id, status: "active", limit: 5 },
        });
        const sub = rows.find((r) => r.user_id === u.id);
        if (!sub) throw new Error("No active subscription found");
        await revokeBplus({ data: { subscription_id: sub.id } });
        toast.success("Revoked Bimyah!+");
        await refresh();
      } catch (e: unknown) {
        toast.error(String((e as Error)?.message ?? e));
      }
      return;
    }
    const planInput = prompt(
      `Grant Bimyah!+ to ${u.display_name}.\nEnter plan: lifetime, monthly, or annual`,
      "lifetime",
    );
    if (!planInput) return;
    const plan = planInput.trim().toLowerCase();
    if (!["lifetime", "monthly", "annual"].includes(plan)) {
      toast.error("Invalid plan");
      return;
    }
    try {
      await grantBplus({
        data: { user_id: u.id, plan: plan as "lifetime" | "monthly" | "annual" },
      });
      toast.success("Granted Bimyah!+");
      await refresh();
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    }
  }

  async function handleGiftCurrency(u: UserRow, currency: "bimbucks" | "bimbits") {
    const label = currency === "bimbucks" ? "Bimbucks" : "Bimbits";
    const input = prompt(`Gift ${label} to ${u.display_name}.\nAmount:`, "100");
    if (!input) return;
    const amount = parseInt(input, 10);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error("Invalid amount");
      return;
    }
    const memoInput = prompt(
      `Memo (optional) — shown in ${u.display_name}'s bank activity:`,
      "",
    );
    if (memoInput === null) return;
    const memo = memoInput.trim().slice(0, 140);
    try {
      await giftUserCurrency({
        data: { user_id: u.id, currency, amount, memo: memo || undefined },
      });
      toast.success(`Gifted ${amount.toLocaleString()} ${label} to ${u.display_name}`);
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    }
  }

  async function handleAssignSponsor(u: UserRow) {
    const input = prompt(`Assign sponsor for ${u.display_name}.\nEnter sponsor's username:`);
    if (!input) return;
    const sponsor_username = input.trim();
    if (!sponsor_username) return;
    try {
      const res = await adminAssignSponsor({ data: { user_id: u.id, sponsor_username } });
      toast.success(`Sponsor set to ${res.sponsor}`);
      await refresh();
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    }
  }

  return (
    <div className="space-y-4">
      <CreateAccountCard onCreated={() => void refresh()} />
      <div className="flex items-center gap-2">
        <Input
          placeholder="Search by display name"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void refresh()}
          className="max-w-xs"
        />
        <Button variant="outline" onClick={() => void refresh()} disabled={loading}>
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Search"}
        </Button>
      </div>

      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="p-2">User</th>
              <th className="p-2">Sponsor</th>
              <th className="p-2">Bimyah!+</th>
              <th className="p-2">Joined</th>
              <th className="p-2">Grant B+</th>
              <th className="p-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((u) => {
              const isAdmin = u.roles.includes("admin");
              const isMe = me?.id === u.id;
              return (
                <tr key={u.id} className="border-t">
                  <td className="p-2">
                    <div className="font-medium flex items-center gap-1">
                      <Link
                        to="/admin/users/$userId"
                        params={{ userId: u.id }}
                        className="hover:underline text-primary"
                      >
                        {u.display_name}
                      </Link>
                      {isAdmin && <Badge variant="default">Admin</Badge>}
                      {u.founding_member && <Crown className="h-3 w-3 text-amber-500" />}
                    </div>
                    <div className="text-xs text-muted-foreground truncate max-w-[220px]">
                      {u.email ?? <span className="font-mono">{u.id.slice(0, 8)}…</span>}
                    </div>
                  </td>
                  <td className="p-2 text-xs">
                    {u.sponsor ? (
                      <span className="text-foreground">{u.sponsor}</span>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[10px]"
                        onClick={() => void handleAssignSponsor(u)}
                      >
                        Assign
                      </Button>
                    )}
                  </td>
                  <td className="p-2 text-xs">{u.active_plan ?? "—"}</td>
                  <td className="p-2 text-xs">{new Date(u.created_at).toLocaleDateString()}</td>
                  <td className="p-2">
                    <Button
                      size="sm"
                      variant={u.active_plan ? "destructive" : "default"}
                      onClick={() => void handleGrantBplus(u)}
                    >
                      {u.active_plan ? "Revoke B+" : "Grant B+"}
                    </Button>
                  </td>
                  <td className="p-2 text-right">
                    <div className="flex justify-end gap-1 flex-wrap">
                      <Button
                        size="sm"
                        variant="ghost"
                        title="Gift Bimbucks"
                        onClick={() => void handleGiftCurrency(u, "bimbucks")}
                      >
                        <BimbucksIcon size={16} />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        title="Gift Bimbits"
                        onClick={() => void handleGiftCurrency(u, "bimbits")}
                      >
                        <BimbitsIcon size={16} />
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isMe && isAdmin}
                        onClick={() => void toggleAdmin(u)}
                      >
                        {isAdmin ? "Demote" : "Make admin"}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => void toggleFounder(u)}>
                        <Crown
                          className={`h-4 w-4 ${u.founding_member ? "text-amber-500" : "text-muted-foreground"}`}
                        />
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={isMe}
                        onClick={() => {
                          setDeleteTarget(u);
                          setDeleteConfirm("");
                        }}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {!rows.length && !loading && (
              <tr>
                <td colSpan={6} className="p-6 text-center text-muted-foreground text-sm">
                  No users
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>

      <AlertDialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
            setDeleteConfirm("");
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="text-destructive">
              Permanently delete account
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3 text-sm">
                <p>
                  You are about to permanently delete{" "}
                  <span className="font-semibold text-foreground">
                    {deleteTarget?.display_name}
                  </span>
                  's account and all associated data. This cannot be undone.
                </p>
                <p>
                  Type <span className="font-mono font-bold">DELETE</span> below to confirm.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            autoFocus
            value={deleteConfirm}
            onChange={(e) => setDeleteConfirm(e.target.value)}
            placeholder="DELETE"
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteConfirm !== "DELETE" || deleting || !deleteTarget}
              onClick={async (e) => {
                e.preventDefault();
                if (!deleteTarget) return;
                setDeleting(true);
                try {
                  await deleteUserAccount({
                    data: { user_id: deleteTarget.id, confirm: "DELETE" },
                  });
                  toast.success(`Deleted ${deleteTarget.display_name}`);
                  setDeleteTarget(null);
                  setDeleteConfirm("");
                  await refresh();
                } catch (err: unknown) {
                  toast.error(String((err as Error)?.message ?? err));
                } finally {
                  setDeleting(false);
                }
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : "Delete account"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ---------- Config ----------
function ConfigTab() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    lifetime_quota: 0,
    lifetime_price_cents: 0,
    monthly_price_cents: 0,
    annual_price_cents: 0,
  });
  const [meta, setMeta] = useState<{ lifetime_sold: number; updated_at: string } | null>(null);

  async function refresh() {
    setLoading(true);
    try {
      const cfg = await getAdminBplusConfig();
      setForm({
        lifetime_quota: cfg.lifetime_quota,
        lifetime_price_cents: cfg.lifetime_price_cents,
        monthly_price_cents: cfg.monthly_price_cents,
        annual_price_cents: cfg.annual_price_cents,
      });
      setMeta({ lifetime_sold: cfg.lifetime_sold, updated_at: cfg.updated_at });
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  if (loading) return <Loader2 className="h-5 w-5 animate-spin" />;

  return (
    <Card className="max-w-xl p-6 space-y-4">
      <h2 className="text-lg font-semibold">Bimyah!+ pricing & quota</h2>
      <p className="text-sm text-muted-foreground">
        Lifetime sold: <span className="font-medium">{meta?.lifetime_sold ?? 0}</span>
        {meta?.updated_at && <> · Updated {new Date(meta.updated_at).toLocaleString()}</>}
      </p>

      <Field
        label="Lifetime quota (slots)"
        type="int"
        value={form.lifetime_quota}
        onChange={(v) => setForm({ ...form, lifetime_quota: v })}
      />
      <Field
        label="Lifetime price"
        type="cents"
        value={form.lifetime_price_cents}
        onChange={(v) => setForm({ ...form, lifetime_price_cents: v })}
      />
      <Field
        label="Monthly price"
        type="cents"
        value={form.monthly_price_cents}
        onChange={(v) => setForm({ ...form, monthly_price_cents: v })}
      />
      <Field
        label="Annual price"
        type="cents"
        value={form.annual_price_cents}
        onChange={(v) => setForm({ ...form, annual_price_cents: v })}
      />

      <Button
        disabled={saving}
        onClick={async () => {
          setSaving(true);
          try {
            await updateBplusConfig({ data: form });
            toast.success("Saved");
            await refresh();
          } catch (e: unknown) {
            toast.error(String((e as Error)?.message ?? e));
          } finally {
            setSaving(false);
          }
        }}
      >
        {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Save"}
      </Button>
    </Card>
  );
}

function Field({
  label,
  value,
  onChange,
  type,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  type: "int" | "cents";
}) {
  const display = type === "cents" ? (value / 100).toFixed(2) : String(value);
  return (
    <div>
      <label className="text-xs uppercase tracking-wide text-muted-foreground">
        {label} {type === "cents" && <span className="normal-case">(USD)</span>}
      </label>
      <Input
        type="number"
        step={type === "cents" ? "0.01" : "1"}
        min="0"
        value={display}
        onChange={(e) => {
          const n = parseFloat(e.target.value);
          if (Number.isNaN(n)) return onChange(0);
          onChange(type === "cents" ? Math.round(n * 100) : Math.round(n));
        }}
      />
    </div>
  );
}

// ---------- Shares ----------
type ShareStats = {
  total: number;
  last_30d: number;
  last_7d: number;
  web_share_30d: number;
  clipboard_30d: number;
  recent: Array<{
    id: string;
    user_id: string | null;
    method: string;
    source: string | null;
    created_at: string;
    display_name: string;
  }>;
};
type PendingShareClaim = {
  id: string;
  user_id: string;
  claim_date: string;
  post_url: string | null;
  post_platform: string | null;
  created_at: string;
  display_name: string;
};
function SharesTab() {
  const [data, setData] = useState<ShareStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingClaims, setPendingClaims] = useState<PendingShareClaim[]>([]);
  const [pendingTotal, setPendingTotal] = useState(0);
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);

  async function refreshPending() {
    try {
      const r = await listPendingShareClaims({ data: { offset: 0, limit: 100 } });
      setPendingClaims(r.claims as PendingShareClaim[]);
      setPendingTotal(r.total);
    } catch {
      setPendingClaims([]);
      setPendingTotal(0);
    }
  }
  async function loadMorePending() {
    try {
      const r = await listPendingShareClaims({
        data: { offset: pendingClaims.length, limit: 100 },
      });
      setPendingClaims((prev) => [...prev, ...(r.claims as PendingShareClaim[])]);
      setPendingTotal(r.total);
    } catch (e) {
      toast.error(String((e as Error)?.message ?? e));
    }
  }
  useEffect(() => {
    void refreshPending();
  }, []);
  async function reviewClaim(id: string, approve: boolean) {
    if (reviewBusy) return;
    setReviewBusy(id);
    try {
      const r = await reviewShareClaim({ data: { claim_id: id, approve } });
      if (r.ok && approve) toast.success("Approved. 50 Bimbits awarded.");
      else if (r.ok) toast.success("Rejected. No award given.");
      else toast.error("That claim was already reviewed.");
      await refreshPending();
    } catch (e) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setReviewBusy(null);
    }
  }
  async function refresh() {
    setLoading(true);
    try {
      // Client-side; RLS "Admins can view all" policies allow admin reads.
      const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const since7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      // Head counts only: downloading every share event from the
      // last 30 days to tally two methods does not scale (audit L98).
      const countSince = (since: string, method?: string) => {
        let q = supabase
          .from("share_events")
          .select("id", { count: "exact", head: true })
          .gte("created_at", since);
        if (method) q = q.eq("method", method);
        return q;
      };
      const [totalRes, last30Res, last7Res, webShareRes, clipboardRes, recentRes] = await Promise.all([
        supabase.from("share_events").select("id", { count: "exact", head: true }),
        countSince(since30),
        countSince(since7),
        countSince(since30, "web_share"),
        countSince(since30, "clipboard"),
        supabase
          .from("share_events")
          .select("id, user_id, method, source, created_at")
          .order("created_at", { ascending: false })
          .limit(50),
      ]);
      const userIds = Array.from(
        new Set(
          ((recentRes.data ?? []) as Array<{ user_id: string | null }>)
            .map((r) => r.user_id)
            .filter((v): v is string => !!v)
        )
      );
      const nameById = new Map<string, string>();
      if (userIds.length) {
        const { data: profs } = await supabase
          .from("profiles")
          .select("id, display_name")
          .in("id", userIds);
        for (const p of profs ?? []) nameById.set(p.id, p.display_name);
      }
      setData({
        total: totalRes.count ?? 0,
        last_30d: last30Res.count ?? 0,
        last_7d: last7Res.count ?? 0,
        web_share_30d: webShareRes.count ?? 0,
        clipboard_30d: clipboardRes.count ?? 0,
        recent: ((recentRes.data ?? []) as Array<{
          id: string;
          user_id: string | null;
          method: string;
          source: string | null;
          created_at: string;
        }>).map((r) => ({
          ...r,
          display_name: r.user_id ? (nameById.get(r.user_id) ?? "(unknown)") : "Anonymous",
        })),
      });
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  if (loading && !data) return <Loader2 className="h-5 w-5 animate-spin" />;
  if (!data) return null;
  const referral30 =
    (data.recent ?? []).filter(
      (r) =>
        r.method === "referral" &&
        new Date(r.created_at).getTime() >= Date.now() - 30 * 24 * 60 * 60 * 1000,
    ).length;
  const stats = [
    { label: "Total shares", value: String(data.total) },
    { label: "Last 30 days", value: String(data.last_30d) },
    { label: "Last 7 days", value: String(data.last_7d) },
    { label: "Native share (30d)", value: String(data.web_share_30d) },
    { label: "Copied link (30d)", value: String(data.clipboard_30d) },
    { label: "Referral visits (recent)", value: String(referral30) },
  ];
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
          Share activity
        </h2>
        <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={loading}>
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Refresh"}
        </Button>
      </div>
      {pendingClaims.length > 0 && (
        <Card className="overflow-x-auto p-4">
          <h3 className="mb-1 text-sm font-semibold uppercase tracking-wide">
            Share proof waiting for manual review ({pendingTotal})
          </h3>
          <p className="mb-3 text-xs text-muted-foreground">
            These post links could not be verified automatically. No Bimbits have been
            awarded. Open the link, confirm the post is public and about Bimyah, then
            approve or reject.
          </p>
          <div className="space-y-2">
            {pendingClaims.map((c) => (
              <div
                key={c.id}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-white/10 p-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium">
                    {c.display_name}
                    <span className="ml-2 text-xs text-muted-foreground">
                      {c.post_platform ?? "unknown"} · {c.claim_date}
                    </span>
                  </div>
                  {c.post_url && (
                    <a
                      href={c.post_url}
                      target="_blank"
                      rel="noreferrer"
                      className="block truncate text-xs text-sky-400 underline"
                    >
                      {c.post_url}
                    </a>
                  )}
                </div>
                <button
                  type="button"
                  disabled={reviewBusy === c.id}
                  onClick={() => void reviewClaim(c.id, true)}
                  className="btn-3d btn-3d-mint px-3 py-2 text-xs font-bold disabled:opacity-60"
                >
                  Approve 50
                </button>
                <button
                  type="button"
                  disabled={reviewBusy === c.id}
                  onClick={() => void reviewClaim(c.id, false)}
                  className="btn-3d btn-3d-red px-3 py-2 text-xs font-bold disabled:opacity-60"
                >
                  Reject
                </button>
              </div>
            ))}
          </div>
          {pendingClaims.length < pendingTotal && (
            <Button
              variant="outline"
              size="sm"
              className="mt-3"
              onClick={() => void loadMorePending()}
            >
              Load more ({pendingClaims.length} of {pendingTotal} shown)
            </Button>
          )}
        </Card>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        {stats.map((s) => (
          <Card key={s.label} className="p-4">
            <div className="text-xs uppercase tracking-wide text-muted-foreground">{s.label}</div>
            <div className="mt-1 text-2xl font-semibold">{s.value}</div>
          </Card>
        ))}
      </div>
      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="p-2">When</th>
              <th className="p-2">User</th>
              <th className="p-2">Method</th>
              <th className="p-2">Source</th>
            </tr>
          </thead>
          <tbody>
            {data.recent.map((r) => (
              <tr key={r.id} className="border-t">
                <td className="p-2 text-xs">{new Date(r.created_at).toLocaleString()}</td>
                <td className="p-2">
                  <div className="font-medium">{r.display_name}</div>
                  {r.user_id && (
                    <div className="text-xs text-muted-foreground font-mono">
                      {r.user_id.slice(0, 8)}…
                    </div>
                  )}
                </td>
                <td className="p-2">
                  <Badge variant={r.method === "web_share" ? "default" : r.method === "referral" ? "outline" : "secondary"}>
                    {r.method === "web_share" ? "Native share" : r.method === "referral" ? "Referral visit" : "Copied link"}
                  </Badge>
                </td>
                <td className="p-2 text-xs">{r.source}</td>
              </tr>
            ))}
            {data.recent.length === 0 && (
              <tr>
                <td colSpan={4} className="p-4 text-center text-sm text-muted-foreground">
                  No shares yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ---------- Gifts (random gift purchasers) ----------
type GiftEntry = {
  id: string;
  status: "pending" | "fulfilled" | "refunded";
  created_at: string;
  allocated_at: string | null;
  recipient_user_id: string | null;
  recipient_display_name: string | null;
  amount_cents: number;
};
type GiftPurchasers = Array<{
  purchaser_id: string;
  display_name: string;
  email: string | null;
  total_purchased: number;
  pending: number;
  fulfilled: number;
  total_amount_cents: number;
  first_purchase_at: string;
  last_purchase_at: string;
  gifts: GiftEntry[];
}>;

function GiftsTab() {
  const { user: me } = useAuth();
  const [purchasers, setPurchasers] = useState<GiftPurchasers>([]);
  const [loading, setLoading] = useState(true);
  const [allocating, setAllocating] = useState<string | null>(null);
  const [recipientByGift, setRecipientByGift] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<string | null>(null);

  async function refresh() {
    setLoading(true);
    try {
      // Client-side; RLS "Admins can view all" policies allow admin reads.
      const { data: gifts, error } = await supabase
        .from("bplus_gifts")
        .select(
          "id, purchaser_id, status, recipient_user_id, amount_cents, created_at, allocated_at"
        )
        .eq("gift_type", "random")
        .order("created_at", { ascending: false })
        .limit(500);
      if (error) throw new Error(error.message);
      const rows = (gifts ?? []) as Array<{
        id: string;
        purchaser_id: string;
        status: "pending" | "fulfilled" | "refunded";
        recipient_user_id: string | null;
        amount_cents: number;
        created_at: string;
        allocated_at: string | null;
      }>;
      const purchaserIds = Array.from(new Set(rows.map((r) => r.purchaser_id)));
      const recipientIds = Array.from(
        new Set(rows.map((r) => r.recipient_user_id).filter((v): v is string => !!v))
      );
      const allIds = Array.from(new Set([...purchaserIds, ...recipientIds]));
      const profById = new Map<string, string>();
      if (allIds.length) {
        const { data: profs } = await supabase
          .from("profiles")
          .select("id, display_name")
          .in("id", allIds);
        for (const p of profs ?? []) profById.set(p.id, p.display_name);
      }
      const byPurchaser = new Map<string, GiftPurchasers[number]>();
      for (const r of rows) {
        const recipientName = r.recipient_user_id
          ? (profById.get(r.recipient_user_id) ?? null)
          : null;
        const giftEntry: GiftEntry = {
          id: r.id,
          status: r.status,
          created_at: r.created_at,
          allocated_at: r.allocated_at,
          recipient_user_id: r.recipient_user_id,
          recipient_display_name: recipientName,
          amount_cents: r.amount_cents,
        };
        const existing = byPurchaser.get(r.purchaser_id);
        if (existing) {
          existing.total_purchased += 1;
          existing.total_amount_cents += r.amount_cents;
          if (r.status === "pending") existing.pending += 1;
          if (r.status === "fulfilled") existing.fulfilled += 1;
          if (r.created_at < existing.first_purchase_at)
            existing.first_purchase_at = r.created_at;
          if (r.created_at > existing.last_purchase_at)
            existing.last_purchase_at = r.created_at;
          existing.gifts.push(giftEntry);
        } else {
          byPurchaser.set(r.purchaser_id, {
            purchaser_id: r.purchaser_id,
            display_name: profById.get(r.purchaser_id) ?? "(unknown)",
            email: null,
            total_purchased: 1,
            pending: r.status === "pending" ? 1 : 0,
            fulfilled: r.status === "fulfilled" ? 1 : 0,
            total_amount_cents: r.amount_cents,
            first_purchase_at: r.created_at,
            last_purchase_at: r.created_at,
            gifts: [giftEntry],
          });
        }
      }
      setPurchasers(
        Array.from(byPurchaser.values()).sort((a, b) =>
          b.last_purchase_at > a.last_purchase_at ? 1 : -1
        )
      );
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  async function handleAllocate(giftId: string) {
    const recipientId = (recipientByGift[giftId] ?? "").trim();
    if (!recipientId) {
      toast.error("Enter a recipient user ID");
      return;
    }
    setAllocating(giftId);
    try {
      // Server function (audit 2026-12-25 #118): claims the gift
      // with a conditional pending transition before granting, so
      // one gift cannot be allocated twice.
      await allocateRandomGift({
        data: { gift_id: giftId, recipient_id: recipientId },
      });
      toast.success("Gift allocated");
      setRecipientByGift((m) => ({ ...m, [giftId]: "" }));
      await refresh();
    } catch (e: unknown) {
      toast.error(String((e as Error)?.message ?? e));
    } finally {
      setAllocating(null);
    }
  }

  if (loading && !purchasers.length) return <Loader2 className="h-5 w-5 animate-spin" />;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
          Random gift purchasers
        </h2>
        <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={loading}>
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Refresh"}
        </Button>
      </div>

      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="p-2">Purchaser</th>
              <th className="p-2">Email</th>
              <th className="p-2">Total</th>
              <th className="p-2">Pending</th>
              <th className="p-2">Allocated</th>
              <th className="p-2">Spent</th>
              <th className="p-2">Last purchase</th>
              <th className="p-2"></th>
            </tr>
          </thead>
          <tbody>
            {purchasers.map((p) => (
              <Fragment key={p.purchaser_id}>
                <tr key={p.purchaser_id} className="border-t">
                  <td className="p-2">
                    <div className="font-medium">{p.display_name}</div>
                    <div className="text-xs text-muted-foreground font-mono">
                      {p.purchaser_id.slice(0, 8)}…
                    </div>
                  </td>
                  <td className="p-2 text-xs">{p.email ?? "—"}</td>
                  <td className="p-2 font-medium">{p.total_purchased}</td>
                  <td className="p-2">
                    <Badge variant={p.pending > 0 ? "default" : "secondary"}>{p.pending}</Badge>
                  </td>
                  <td className="p-2">{p.fulfilled}</td>
                  <td className="p-2 text-xs">{fmtCents(p.total_amount_cents)}</td>
                  <td className="p-2 text-xs">
                    {new Date(p.last_purchase_at).toLocaleDateString()}
                  </td>
                  <td className="p-2 text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setExpanded(expanded === p.purchaser_id ? null : p.purchaser_id)
                      }
                    >
                      {expanded === p.purchaser_id ? "Hide" : "Manage"}
                    </Button>
                  </td>
                </tr>
                {expanded === p.purchaser_id && (
                  <tr className="border-t bg-muted/20">
                    <td colSpan={8} className="p-3">
                      <div className="space-y-2">
                        {p.gifts.map((g) => (
                          <div
                            key={g.id}
                            className="flex flex-wrap items-center gap-2 rounded-md border bg-background p-2 text-xs"
                          >
                            <Badge variant={g.status === "pending" ? "default" : "secondary"}>
                              {g.status}
                            </Badge>
                            <span className="text-muted-foreground">
                              Gift {g.id.slice(0, 8)}… · {fmtCents(g.amount_cents)} ·{" "}
                              {new Date(g.created_at).toLocaleString()}
                            </span>
                            {g.status === "fulfilled" && g.recipient_display_name && (
                              <span className="ml-auto text-muted-foreground">
                                → {g.recipient_display_name}
                              </span>
                            )}
                            {g.status === "pending" && (
                              <div className="ml-auto flex items-center gap-2">
                                <Input
                                  placeholder="Recipient user UUID"
                                  value={recipientByGift[g.id] ?? ""}
                                  onChange={(e) =>
                                    setRecipientByGift((m) => ({ ...m, [g.id]: e.target.value }))
                                  }
                                  className="h-8 w-72 text-xs"
                                />
                                <Button
                                  size="sm"
                                  disabled={allocating === g.id}
                                  onClick={() => void handleAllocate(g.id)}
                                >
                                  {allocating === g.id ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    "Allocate"
                                  )}
                                </Button>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {!purchasers.length && !loading && (
              <tr>
                <td colSpan={8} className="p-6 text-center text-sm text-muted-foreground">
                  No random gifts purchased yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
