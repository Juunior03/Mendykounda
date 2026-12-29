/**
 * Facture d'une commande payée, à enregistrer en PDF depuis le navigateur
 * (Imprimer → Enregistrer au format PDF). Visible par le client de la
 * commande et par l'équipe de la ferme (règles d'accès de la base).
 * Le numéro est attribué par la base au paiement (MK-AAAA-00001…).
 */
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Download } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/lib/auth";
import { useFarm, type FarmSettings } from "@/lib/farm";
import { formatPrice, orNull } from "@/lib/format";
import {
  PAYMENT_METHOD_LABEL,
  formatWeight,
  lineQuantity,
  lineTotal,
  orderNumber,
} from "@/lib/orders";
import { BrandLogo } from "@/components/brand-logo";
import { Button } from "@/components/ui/button";

export const Route = createFileRoute("/_app/facture/$orderId")({
  component: InvoicePage,
  head: () => ({
    meta: [{ title: "Facture — MendyKounda" }, { name: "robots", content: "noindex" }],
  }),
});

const invoiceQuery = (orderId: string) => ({
  queryKey: ["invoice", orderId],
  queryFn: async () => {
    const { data, error } = await supabase
      .from("orders")
      .select(
        "id, created_at, paid_at, payment_method, payment_status, invoice_number, invoice_issued_at, total_amount, delivery_fee, shipping_full_name, shipping_phone, shipping_address, shipping_city, order_items(id, product_name, quantity, unit_price, sold_by_weight, actual_quantity, products(unit))",
      )
      .eq("id", orderId)
      .maybeSingle();
    if (error) throw error;
    return data;
  },
});

type Invoice = NonNullable<Awaited<ReturnType<ReturnType<typeof invoiceQuery>["queryFn"]>>>;

/** Quantité facturée : poids pesé (« 4,3 kg ») ou nombre d'unités. */
const quantityLabel = (i: Invoice["order_items"][number]) =>
  i.actual_quantity == null
    ? String(i.quantity)
    : formatWeight(lineQuantity(i), i.products?.unit ?? "kg");

const longDate = (iso: string) =>
  new Date(iso).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });

function InvoicePage() {
  const { orderId } = Route.useParams();
  const { user, loading, isAdmin } = useAuth();
  const navigate = useNavigate();
  const { data: invoice, isLoading } = useQuery({ ...invoiceQuery(orderId), enabled: !!user });

  useEffect(() => {
    if (!loading && !user)
      void navigate({ to: "/auth", search: { redirect: `/facture/${orderId}` } });
  }, [loading, user, navigate, orderId]);

  // Nom du fichier PDF proposé par le navigateur.
  useEffect(() => {
    if (invoice?.invoice_number) document.title = `Facture ${invoice.invoice_number}`;
  }, [invoice?.invoice_number]);

  if (loading || isLoading || !user) {
    return (
      <div className="container-editorial py-20 text-sm text-muted-foreground">Chargement…</div>
    );
  }
  if (!invoice?.invoice_number) {
    return (
      <div className="container-editorial py-20">
        <h1 className="text-2xl font-medium">Facture indisponible</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          La facture est disponible une fois la commande payée.
        </p>
        <Link to="/orders" className="mt-4 inline-block text-sm underline">
          ← Mes commandes
        </Link>
      </div>
    );
  }

  return (
    <div className="container-editorial max-w-3xl py-8 md:py-12 print:max-w-none print:p-0">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 print:hidden">
        {isAdmin ? (
          <Link
            to="/admin/orders/$orderId"
            params={{ orderId: invoice.id }}
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" /> Fiche commande
          </Link>
        ) : (
          <Link
            to="/orders"
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" /> Mes commandes
          </Link>
        )}
        <div className="text-right">
          <Button onClick={() => globalThis.print()}>
            <Download className="h-4 w-4" /> Télécharger en PDF
          </Button>
          <p className="mt-1 text-xs text-muted-foreground">
            Choisissez « Enregistrer au format PDF » comme imprimante.
          </p>
        </div>
      </div>
      <InvoiceDocument invoice={invoice} />
    </div>
  );
}

function SellerBlock({ farm }: Readonly<{ farm: FarmSettings }>) {
  const legalName = orNull(farm.legal_name) ?? farm.name;
  return (
    <div>
      <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">Vendeur</p>
      <p className="mt-1 font-semibold">{legalName}</p>
      {legalName !== farm.name && <p>{farm.name}</p>}
      {farm.address && <p>{farm.address}</p>}
      <p>{farm.location}</p>
      {farm.phone && <p>Tél. {farm.phone}</p>}
      {farm.email && <p>{farm.email}</p>}
      {farm.ninea && <p>NINEA : {farm.ninea}</p>}
      {farm.rccm && <p>RCCM : {farm.rccm}</p>}
    </div>
  );
}

function InvoiceDocument({ invoice }: Readonly<{ invoice: Invoice }>) {
  const farm = useFarm();
  const items = invoice.order_items ?? [];
  const subtotal = items.reduce((s, i) => s + lineTotal(i), 0);
  const fee = Number(invoice.delivery_fee ?? 0);
  const total = Number(invoice.total_amount);
  const payment = PAYMENT_METHOD_LABEL[invoice.payment_method] ?? invoice.payment_method;

  return (
    <article className="rounded-lg border border-border bg-white p-4 text-sm text-black shadow-soft sm:p-6 md:p-10 print:border-0 print:p-0 print:shadow-none">
      <header className="flex flex-wrap items-start justify-between gap-6 border-b-2 border-[#14532d] pb-5">
        <BrandLogo />
        <div className="sm:text-right">
          <p className="text-2xl font-bold tracking-tight">FACTURE</p>
          <p className="mt-1 font-mono font-semibold">{invoice.invoice_number}</p>
          <p>Date : {longDate(invoice.invoice_issued_at ?? invoice.created_at)}</p>
          <p className="text-gray-600">Commande n° {orderNumber(invoice.id)}</p>
        </div>
      </header>

      <div className="mt-6 grid gap-6 sm:grid-cols-2">
        <SellerBlock farm={farm} />
        <div className="sm:text-right">
          <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">Client</p>
          <p className="mt-1 font-semibold">{invoice.shipping_full_name}</p>
          <p>{invoice.shipping_address}</p>
          <p>{invoice.shipping_city}</p>
          <p>Tél. {invoice.shipping_phone}</p>
        </div>
      </div>

      {/* Mobile : une ligne par article (le tableau reste pour l'écran large et le PDF). */}
      <ul className="mt-8 divide-y divide-gray-300 border-y-2 border-black sm:hidden print:hidden">
        {items.map((i) => (
          <li key={i.id} className="flex items-start justify-between gap-3 py-2">
            <span className="min-w-0">
              <span className="block">{i.product_name}</span>
              <span className="block text-xs text-gray-600">
                {quantityLabel(i)} × {formatPrice(Number(i.unit_price))}
                {i.products?.unit ? ` / ${i.products.unit}` : ""}
              </span>
            </span>
            <span className="shrink-0 tabular-nums">{formatPrice(lineTotal(i))}</span>
          </li>
        ))}
      </ul>
      <dl className="mt-3 space-y-1 sm:hidden print:hidden">
        <div className="flex justify-between">
          <dt>Sous-total</dt>
          <dd className="tabular-nums">{formatPrice(subtotal)}</dd>
        </div>
        <div className="flex justify-between">
          <dt>Livraison</dt>
          <dd className="tabular-nums">{fee > 0 ? formatPrice(fee) : "Offerte"}</dd>
        </div>
        <div className="flex justify-between text-base font-bold">
          <dt>Total</dt>
          <dd className="tabular-nums">{formatPrice(total)}</dd>
        </div>
      </dl>

      <div className="mt-8 hidden sm:block print:block">
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b-2 border-black text-left">
              <th className="py-2">Désignation</th>
              <th className="py-2 pl-3 text-right">Quantité</th>
              <th className="py-2 pl-3 text-right">Prix unitaire</th>
              <th className="py-2 pl-3 text-right">Montant</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => {
              const unit = i.products?.unit ?? null;
              return (
                <tr key={i.id} className="border-b border-gray-300">
                  <td className="py-2 pr-2">{i.product_name}</td>
                  <td className="whitespace-nowrap py-2 pl-3 text-right tabular-nums">
                    {quantityLabel(i)}
                  </td>
                  <td className="whitespace-nowrap py-2 pl-3 text-right tabular-nums">
                    {formatPrice(Number(i.unit_price))}
                    {unit && <span className="text-gray-500"> / {unit}</span>}
                  </td>
                  <td className="whitespace-nowrap py-2 pl-3 text-right tabular-nums">
                    {formatPrice(lineTotal(i))}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={3} className="pr-3 pt-3 text-right">
                Sous-total
              </td>
              <td className="whitespace-nowrap pt-3 text-right tabular-nums">
                {formatPrice(subtotal)}
              </td>
            </tr>
            <tr>
              <td colSpan={3} className="pr-3 text-right">
                Livraison
              </td>
              <td className="whitespace-nowrap text-right tabular-nums">
                {fee > 0 ? formatPrice(fee) : "Offerte"}
              </td>
            </tr>
            <tr className="text-base font-bold">
              <td colSpan={3} className="pr-3 pt-2 text-right">
                Total
              </td>
              <td className="whitespace-nowrap pt-2 text-right tabular-nums">
                {formatPrice(total)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      <p className="mt-6 rounded border border-gray-400 p-3">
        <strong>Payée</strong>
        {invoice.paid_at ? ` le ${longDate(invoice.paid_at)}` : ""} · {payment}
        {invoice.payment_status === "refunded" && " · Remboursée depuis"}
      </p>

      <footer className="mt-8 space-y-1 border-t border-gray-300 pt-4 text-xs text-gray-600">
        {farm.invoice_tax_note && <p>{farm.invoice_tax_note}</p>}
        <p>Montants en francs CFA (F CFA). Merci de votre confiance !</p>
      </footer>
    </article>
  );
}
