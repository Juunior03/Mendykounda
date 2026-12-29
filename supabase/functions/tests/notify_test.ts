/**
 * Tests des notifications de commande (sans réseau) :
 *   deno test --allow-env --allow-net supabase/functions/tests/
 */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@1";
import {
  brevo,
  buildCustomerEmail,
  buildSms,
  buildStatusEmail,
  type Channel,
  formatFcfa,
  gsm7Length,
  isGsm7,
  normalizeSenegalPhone,
  notifyOrder,
  type NotifyConfig,
  type NotifyOrder,
  type NotifyRepo,
  notifyStatus,
} from "../_shared/notify.ts";
import { handle } from "../order-notify/index.ts";

/** Adresse fictive des requêtes de test (jamais appelée). */
const TEST_URL = "https://test.invalid/";

const USER = "11111111-1111-1111-1111-111111111111";
const ORDER = "0f3a9c21-2222-4222-8222-222222222222";
const SITE = "https://mendykounda.sn";

const order = (over: Partial<NotifyOrder> = {}): NotifyOrder => ({
  id: ORDER,
  user_id: USER,
  created_at: "2026-10-12T10:00:00Z",
  total_amount: "13500.00",
  status: "pending",
  payment_method: "cash_on_delivery",
  shipping_full_name: "Awa Diop",
  shipping_phone: "77 123 45 67",
  shipping_address: "Rue 10, Sicap Liberté",
  shipping_city: "Dakar",
  notes: null,
  items: [
    { product_name: "Poulet fermier", quantity: 2, unit_price: "5500.00" },
    { product_name: "Plateau de 30 œufs", quantity: 1, unit_price: "2500.00" },
  ],
  ...over,
});

const ADMIN = "44444444-4444-4444-8444-444444444444";

function memoryRepo(o: NotifyOrder | null = order(), email: string | null = "awa@example.sn") {
  const sent: Record<Channel, string | null> = { email: null, sms: null };
  const statusSent = new Set<string>();
  const repo: NotifyRepo & { sent: typeof sent; statusSent: typeof statusSent } = {
    sent,
    statusSent,
    isAdmin: (uid) => Promise.resolve(uid === ADMIN),
    claimStatus: (id, kind, at) => {
      const key = `${id}|${kind}|${at}`;
      if (statusSent.has(key)) return Promise.resolve(false);
      statusSent.add(key);
      return Promise.resolve(true);
    },
    releaseStatus: (id, kind, at) => {
      statusSent.delete(`${id}|${kind}|${at}`);
      return Promise.resolve();
    },
    getOrder: (id) => Promise.resolve(id === o?.id ? o : null),
    getUserEmail: () => Promise.resolve(email),
    claim: (_id, ch) => {
      if (sent[ch]) return Promise.resolve(false);
      sent[ch] = "now";
      return Promise.resolve(true);
    },
    release: (_id, ch) => {
      sent[ch] = null;
      return Promise.resolve();
    },
  };
  return repo;
}

function fakeSenders(fail: Partial<Record<Channel, boolean>> = {}) {
  const emails: { to: string; subject: string; html: string; text: string }[] = [];
  const sms: { recipient: string; content: string }[] = [];
  return {
    emails,
    sms,
    mailer: {
      sendEmail: (m: { to: string; subject: string; html: string; text: string }) => {
        if (fail.email) return Promise.reject(new Error("Brevo KO"));
        emails.push(m);
        return Promise.resolve();
      },
    },
    smsSender: {
      sendSms: (m: { recipient: string; content: string }) => {
        if (fail.sms) return Promise.reject(new Error("Brevo KO"));
        sms.push(m);
        return Promise.resolve();
      },
    },
  };
}

const fullConfig = {
  siteUrl: SITE,
  emailFrom: { email: "commandes@mendykounda.sn", name: "MendyKounda" },
  smsSender: "MendyKounda",
  adminEmail: "ferme@mendykounda.sn",
};

/* ---------------- mise en forme ---------------- */

Deno.test("normalizeSenegalPhone", () => {
  assertEquals(normalizeSenegalPhone("77 123 45 67"), "221771234567");
  assertEquals(normalizeSenegalPhone("+221 77 123 45 67"), "221771234567");
  assertEquals(normalizeSenegalPhone("00221771234567"), "221771234567");
  assertEquals(normalizeSenegalPhone("221-70-123-45-67"), "221701234567");
  assertEquals(normalizeSenegalPhone("33 812 34 56"), null); // fixe : pas de SMS
  assertEquals(normalizeSenegalPhone("+33 6 12 34 56 78"), null); // étranger
  assertEquals(normalizeSenegalPhone("123"), null);
});

Deno.test("formatFcfa", () => {
  assertEquals(formatFcfa("13500.00"), "13 500 F CFA");
  assertEquals(formatFcfa(1000000), "1 000 000 F CFA");
  assertEquals(formatFcfa(500), "500 F CFA");
});

Deno.test("SMS : un seul SMS GSM-7 avec n°, total, dates et lien", () => {
  const s = buildSms(order(), SITE);
  assert(isGsm7(s), s);
  assert(gsm7Length(s) <= 160, `${gsm7Length(s)} caractères`);
  assertStringIncludes(s, "0F3A9C21");
  assertStringIncludes(s, "13 500 F CFA");
  assertStringIncludes(s, "du 13/10 au 15/10");
  assertStringIncludes(s, `${SITE}/orders`);
});

Deno.test("SMS : lien retiré si le message dépasserait 160 caractères", () => {
  const s = buildSms(
    order(),
    "https://une-adresse-de-site-vraiment-tres-longue-pour-le-test.example.com",
  );
  assert(gsm7Length(s) <= 160);
  assert(!s.includes("Suivi"));
});

Deno.test("e-mail client : contenu et échappement HTML", () => {
  const m = buildCustomerEmail(
    order({
      items: [{ product_name: "<script>alert(1)</script>", quantity: 1, unit_price: 1000 }],
      total_amount: 1000,
    }),
    SITE,
  );
  assertStringIncludes(m.subject, "0F3A9C21");
  assertStringIncludes(m.html, "&lt;script&gt;");
  assert(!m.html.includes("<script>"));
  assertStringIncludes(m.html, `${SITE}/orders`);
  assertStringIncludes(m.html, "Merci Awa");
  assertStringIncludes(m.text, "Total : 1 000 F CFA");
});

/* ---------------- orchestration ---------------- */

Deno.test("notifyOrder : e-mail client + alerte ferme + SMS, une seule fois", async () => {
  const repo = memoryRepo();
  const f = fakeSenders();
  const deps = { repo, mailer: f.mailer, sms: f.smsSender, config: fullConfig };

  assertEquals(await notifyOrder(deps, USER, ORDER), { email: "sent", sms: "sent" });
  assertEquals(
    f.emails.map((e) => e.to),
    ["awa@example.sn", "ferme@mendykounda.sn"],
  );
  assertEquals(f.sms, [{ recipient: "221771234567", content: buildSms(order(), SITE) }]);

  // Deuxième appel (double clic, rechargement…) : rien n'est renvoyé.
  assertEquals(await notifyOrder(deps, USER, ORDER), {
    email: "already_sent",
    sms: "already_sent",
  });
  assertEquals(f.emails.length, 2);
  assertEquals(f.sms.length, 1);
});

Deno.test("notifyOrder : un échec libère la réservation pour réessayer", async () => {
  const repo = memoryRepo();
  const ko = fakeSenders({ email: true, sms: true });
  const res = await notifyOrder(
    { repo, mailer: ko.mailer, sms: ko.smsSender, config: fullConfig },
    USER,
    ORDER,
  );
  assertEquals(res, { email: "failed", sms: "failed" });
  assertEquals(repo.sent, { email: null, sms: null });

  const ok = fakeSenders();
  const res2 = await notifyOrder(
    { repo, mailer: ok.mailer, sms: ok.smsSender, config: fullConfig },
    USER,
    ORDER,
  );
  assertEquals(res2, { email: "sent", sms: "sent" });
});

Deno.test("notifyOrder : canaux ignorés si non configurés ou numéro invalide", async () => {
  const f = fakeSenders();
  assertEquals(await notifyOrder({ repo: memoryRepo(), config: { siteUrl: SITE } }, USER, ORDER), {
    email: "skipped",
    sms: "skipped",
  });
  assertEquals(
    await notifyOrder(
      {
        repo: memoryRepo(order({ shipping_phone: "33 812 34 56" })),
        mailer: f.mailer,
        sms: f.smsSender,
        config: fullConfig,
      },
      USER,
      ORDER,
    ),
    { email: "sent", sms: "skipped" },
  );
  assertEquals(
    await notifyOrder(
      { repo: memoryRepo(order(), null), mailer: f.mailer, sms: f.smsSender, config: fullConfig },
      USER,
      ORDER,
    ),
    { email: "skipped", sms: "sent" },
  );
});

Deno.test("notifyOrder : refuse la commande d'un autre, ignore une commande annulée", async () => {
  const f = fakeSenders();
  await assertRejects(
    () =>
      notifyOrder(
        { repo: memoryRepo(), mailer: f.mailer, sms: f.smsSender, config: fullConfig },
        "autre",
        ORDER,
      ),
    Error,
    "introuvable",
  );
  assertEquals(
    await notifyOrder(
      {
        repo: memoryRepo(order({ status: "cancelled" })),
        mailer: f.mailer,
        sms: f.smsSender,
        config: fullConfig,
      },
      USER,
      ORDER,
    ),
    { email: "skipped", sms: "skipped" },
  );
  assertEquals(f.emails.length + f.sms.length, 0);
});

/* ---------------- handler HTTP ---------------- */

Deno.test("order-notify : authentification et validation", async () => {
  const f = fakeSenders();
  const deps = (uid: string | null) => ({
    repo: memoryRepo(),
    mailer: f.mailer,
    sms: f.smsSender,
    config: fullConfig,
    userId: () => Promise.resolve(uid),
  });
  const post = (body: unknown) =>
    new Request(TEST_URL, { method: "POST", body: JSON.stringify(body) });
  assertEquals((await handle(post({ order_id: ORDER }), deps(null))).status, 401);
  assertEquals((await handle(post({ order_id: "x" }), deps(USER))).status, 400);
  assertEquals(
    (await handle(post({ order_id: ORDER }), deps("33333333-3333-3333-3333-333333333333"))).status,
    404,
  );
  const ok = await handle(post({ order_id: ORDER }), deps(USER));
  assertEquals(await ok.json(), { email: "sent", sms: "sent" });
});

/* ---------------- client Brevo contre un faux serveur ---------------- */

Deno.test("brevo : requêtes e-mail et SMS conformes", async () => {
  const seen: { path: string; key: string | null; body: Record<string, unknown> }[] = [];
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    seen.push({
      path: new URL(req.url).pathname,
      key: req.headers.get("api-key"),
      body: await req.json(),
    });
    if (seen.length === 3) return new Response('{"code":"unauthorized"}', { status: 401 });
    return Response.json({ messageId: "m-1" }, { status: 201 });
  });
  try {
    const client = brevo("xkeysib-TEST", fullConfig, `http://localhost:${server.addr.port}`);
    await client.sendEmail({
      to: "awa@example.sn",
      toName: "Awa Diop",
      subject: "S",
      html: "<p>H</p>",
      text: "T",
    });
    await client.sendSms({ recipient: "221771234567", content: "Bonjour" });
    await assertRejects(
      () => client.sendSms({ recipient: "221771234567", content: "x" }),
      Error,
      "401",
    );

    assertEquals(seen[0].path, "/v3/smtp/email");
    assertEquals(seen[0].key, "xkeysib-TEST");
    assertEquals(seen[0].body, {
      sender: { email: "commandes@mendykounda.sn", name: "MendyKounda" },
      to: [{ email: "awa@example.sn", name: "Awa Diop" }],
      subject: "S",
      htmlContent: "<p>H</p>",
      textContent: "T",
      tags: ["commande"],
    });
    assertEquals(seen[1].path, "/v3/transactionalSMS/send");
    assertEquals(seen[1].body, {
      sender: "MendyKounda",
      recipient: "221771234567",
      content: "Bonjour",
      type: "transactional",
      tag: "commande",
    });
  } finally {
    await server.shutdown();
  }
});

Deno.test("e-mail client : ligne de livraison (payante ou offerte)", () => {
  const paid = buildCustomerEmail(order({ total_amount: 5000, delivery_fee: 2000 }), SITE);
  assertStringIncludes(paid.html, "Livraison");
  assertStringIncludes(paid.html, "2 000 F CFA");
  assertStringIncludes(paid.text, "Livraison : 2 000 F CFA");
  const free = buildCustomerEmail(order(), SITE);
  assertStringIncludes(free.text, "Livraison : offerte");
});

Deno.test("e-mail : pied de page avec les infos de la ferme", () => {
  const def = buildCustomerEmail(order(), SITE);
  assertStringIncludes(def.html, "Ferme MendyKounda");
  const custom = buildCustomerEmail(order(), SITE, {
    name: "Ferme <Test>",
    location: "Bignona",
    phone: "77 000 00 00",
  });
  assertStringIncludes(
    custom.html,
    "Ferme &lt;Test&gt; · Produits fermiers livrés · Bignona · 77 000 00 00",
  );
});

/* ---------------- e-mails de suivi ---------------- */

const shipped = () =>
  order({
    status: "shipped",
    shipped_at: "2026-10-13T08:00:00Z",
    total_amount: "16400.00",
    items: [
      {
        product_name: "Poulet de chair au kg",
        quantity: 4,
        unit_price: "3000.00",
        sold_by_weight: true,
        actual_quantity: 4.3,
        unit: "kg",
      },
      { product_name: "Plateau de 30 œufs", quantity: 1, unit_price: "3500.00" },
    ],
  });

Deno.test("e-mail « en livraison » : poids réel, montant à régler, téléphone", () => {
  const m = buildStatusEmail(shipped(), "shipped", SITE);
  assertEquals(m.subject, "Votre commande 0F3A9C21 est en route — MendyKounda");
  assertStringIncludes(m.html, "pesé : 4,3 kg");
  assertStringIncludes(m.html, "12 900 F CFA");
  assertStringIncludes(m.html, "À régler à la livraison : 16 400 F CFA.");
  assertStringIncludes(m.html, "77 123 45 67");
  assertStringIncludes(m.text, "https://mendykounda.sn/orders");
  const paid = buildStatusEmail(order({ ...shipped(), payment_status: "paid" }), "shipped", SITE);
  assertStringIncludes(paid.html, "déjà réglée");
});

Deno.test("e-mail « livrée » : remerciement, réclamation sous 24 h, avis", () => {
  const m = buildStatusEmail(order({ status: "delivered" }), "delivered", SITE, {
    name: "Ferme MendyKounda",
    location: "Ziguinchor",
    phone: "77 000 00 00",
  });
  assertEquals(m.subject, "Commande 0F3A9C21 livrée — merci !");
  assertStringIncludes(m.html, "sous 24 heures");
  assertStringIncludes(m.html, "77 000 00 00");
  assertStringIncludes(m.html, "Donner mon avis");
});

Deno.test("e-mail « annulée » : motif échappé et remboursement si payée", () => {
  const m = buildStatusEmail(
    order({
      status: "cancelled",
      cancel_reason: "Rupture <de stock>",
      payment_status: "paid",
      payment_method: "wave",
    }),
    "cancelled",
    SITE,
  );
  assertEquals(m.subject, "Commande 0F3A9C21 annulée — MendyKounda");
  assertStringIncludes(m.html, "Rupture &lt;de stock&gt;");
  assert(!m.html.includes("<de stock>"));
  assertStringIncludes(m.html, "remboursé sur votre compte Wave sous 7 jours");
  const unpaid = buildStatusEmail(order({ status: "cancelled" }), "cancelled", SITE);
  assert(!unpaid.html.includes("rembours"));
});

Deno.test("notifyStatus : réservé à l'admin, un seul e-mail par passage", async () => {
  const repo = memoryRepo(shipped());
  const f = fakeSenders();
  const deps = { repo, mailer: f.mailer, config: fullConfig };
  await assertRejects(() => notifyStatus(deps, USER, ORDER, "shipped"));
  assertEquals(await notifyStatus(deps, ADMIN, ORDER, "shipped"), { email: "sent" });
  assertEquals(await notifyStatus(deps, ADMIN, ORDER, "shipped"), { email: "already_sent" });
  assertEquals(f.emails.length, 1);
  assertEquals(f.emails[0].to, "awa@example.sn");
});

Deno.test("notifyStatus : nouvelle tentative de livraison = nouvel e-mail", async () => {
  const o = shipped();
  const repo = memoryRepo(o);
  const f = fakeSenders();
  const deps = { repo, mailer: f.mailer, config: fullConfig };
  await notifyStatus(deps, ADMIN, ORDER, "shipped");
  o.shipped_at = "2026-10-14T08:00:00Z"; // livraison échouée puis repartie
  assertEquals(await notifyStatus(deps, ADMIN, ORDER, "shipped"), { email: "sent" });
  assertEquals(f.emails.length, 2);
});

Deno.test("notifyStatus : rien si statut périmé ou e-mail non configuré", async () => {
  const f = fakeSenders();
  const send = (
    o: NotifyOrder,
    kind: "shipped" | "delivered" | "cancelled",
    config: NotifyConfig = fullConfig,
  ) => notifyStatus({ repo: memoryRepo(o), mailer: f.mailer, config }, ADMIN, ORDER, kind);
  assertEquals(await send(shipped(), "delivered"), { email: "skipped" });
  assertEquals(await send(shipped(), "shipped", { ...fullConfig, emailFrom: undefined }), {
    email: "skipped",
  });
  assertEquals(f.emails.length, 0);
});

Deno.test("notifyStatus : un échec libère la réservation pour réessayer", async () => {
  const repo = memoryRepo(shipped());
  const failing = fakeSenders({ email: true });
  assertEquals(
    await notifyStatus(
      { repo, mailer: failing.mailer, config: fullConfig },
      ADMIN,
      ORDER,
      "shipped",
    ),
    { email: "failed" },
  );
  const ok = fakeSenders();
  assertEquals(
    await notifyStatus({ repo, mailer: ok.mailer, config: fullConfig }, ADMIN, ORDER, "shipped"),
    { email: "sent" },
  );
});

Deno.test("order-notify : e-mail de suivi via le handler (type, droits)", async () => {
  const f = fakeSenders();
  const deps = (uid: string) => ({
    repo: memoryRepo(shipped()),
    mailer: f.mailer,
    sms: f.smsSender,
    config: fullConfig,
    userId: () => Promise.resolve(uid),
  });
  const post = (body: unknown) =>
    new Request(TEST_URL, { method: "POST", body: JSON.stringify(body) });
  assertEquals((await handle(post({ order_id: ORDER, kind: "paid" }), deps(ADMIN))).status, 400);
  assertEquals((await handle(post({ order_id: ORDER, kind: "shipped" }), deps(USER))).status, 403);
  const ok = await handle(post({ order_id: ORDER, kind: "shipped" }), deps(ADMIN));
  assertEquals(await ok.json(), { email: "sent" });
  assertEquals(f.sms.length, 0);
});

const cancelledByCustomer = () =>
  order({
    status: "cancelled",
    cancelled_at: "2026-10-13T08:00:00Z",
    cancelled_by: "customer",
    cancel_reason: "Je n'en ai plus besoin",
  });

Deno.test("annulation par le client : confirmation au client + alerte à la ferme", async () => {
  const repo = memoryRepo(cancelledByCustomer());
  const f = fakeSenders();
  const deps = { repo, mailer: f.mailer, config: fullConfig };
  assertEquals(await notifyStatus(deps, USER, ORDER, "cancelled"), { email: "sent" });
  assertEquals(await notifyStatus(deps, USER, ORDER, "cancelled"), { email: "already_sent" });
  assertEquals(f.emails.length, 2);
  assertEquals(f.emails[0].to, "awa@example.sn");
  assertStringIncludes(f.emails[0].html, "est bien annulée");
  assertStringIncludes(f.emails[0].html, "Je n&#39;en ai plus besoin");
  assert(!f.emails[0].html.includes("rembours"));
  assertEquals(f.emails[1].to, "ferme@mendykounda.sn");
  assertEquals(f.emails[1].subject, "Commande 0F3A9C21 annulée par le client");
  assertStringIncludes(f.emails[1].html, "remis en stock");
});

Deno.test("annulation par le client : personne d'autre ne peut rien déclencher", async () => {
  const f = fakeSenders();
  const deps = { repo: memoryRepo(cancelledByCustomer()), mailer: f.mailer, config: fullConfig };
  await assertRejects(() =>
    notifyStatus(deps, "33333333-3333-3333-3333-333333333333", ORDER, "cancelled"),
  );
  // Le client ne peut pas demander les autres e-mails de suivi…
  await assertRejects(() =>
    notifyStatus({ ...deps, repo: memoryRepo(shipped()) }, USER, ORDER, "shipped"),
  );
  // … ni l'e-mail d'une commande annulée par la ferme.
  const byFarm = order({
    status: "cancelled",
    cancelled_at: "2026-10-13T08:00:00Z",
    cancelled_by: "farm",
  });
  await assertRejects(() =>
    notifyStatus({ ...deps, repo: memoryRepo(byFarm) }, USER, ORDER, "cancelled"),
  );
  assertEquals(f.emails.length, 0);
});

Deno.test("annulation par la ferme : e-mail au client, pas d'alerte à la ferme", async () => {
  const f = fakeSenders();
  const repo = memoryRepo(
    order({
      status: "cancelled",
      cancelled_at: "2026-10-13T08:00:00Z",
      cancelled_by: "farm",
      cancel_reason: "Rupture",
    }),
  );
  const res = await notifyStatus(
    { repo, mailer: f.mailer, config: fullConfig },
    ADMIN,
    ORDER,
    "cancelled",
  );
  assertEquals(res, { email: "sent" });
  assertEquals(f.emails.length, 1);
  assertStringIncludes(f.emails[0].html, "a été annulée");
});
