'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, MessageCircle } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { api, type B2bSupplier, type SaleRow } from '@/lib/api';
import { Button, ErrorBox, Loading } from './ui';

const PHONES_KEY = 'cuadra:whatsapp-proveedores';
const inputCls = 'h-10 w-full rounded-lg border border-line bg-white px-3 text-sm outline-none focus:border-brand-500';

/** "2026-12-04" -> "03/12": el proveedor tiene que tenerlo un día antes de la fecha de despacho */
function dayBefore(iso: string) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Pedido por WhatsApp a un proveedor que no usa Cuadra:
 *   Necesito para el día 03/12 5 Sofá Torino Gris
 *   para el día 04/12 2 Poltrona Nido Beige
 * Se suman las cantidades del mismo producto con la misma fecha.
 */
export function buildWhatsappOrder(lines: { deadline: string | null; product: string; quantity: number }[]) {
  const groups = new Map<string, { deadline: string | null; product: string; quantity: number }>();
  for (const l of lines) {
    const k = `${l.deadline ?? ''}|${l.product.toLowerCase()}`;
    const g = groups.get(k) ?? { deadline: l.deadline, product: l.product, quantity: 0 };
    g.quantity += l.quantity;
    groups.set(k, g);
  }
  return [...groups.values()]
    // Primero lo más urgente; las sin fecha al final
    .sort((a, b) => (a.deadline ?? '9999').localeCompare(b.deadline ?? '9999') || a.product.localeCompare(b.product, 'es'))
    .map((g, i) => {
      const when = g.deadline ? `para el día ${dayBefore(g.deadline)}` : 'lo antes posible';
      return `${i === 0 ? `Necesito ${when}` : when} ${g.quantity} ${g.product}`;
    })
    .join('\n');
}

/** Teléfono para wa.me: solo dígitos y con 56 (Chile) si se escribió el celular de 9 dígitos */
function waPhone(v: string) {
  const d = v.replace(/\D/g, '');
  return d.length === 9 && d.startsWith('9') ? `56${d}` : d;
}

function savedPhones(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(PHONES_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

export function WhatsappOrder({ sales, suppliers, onDone }: { sales: SaleRow[]; suppliers: B2bSupplier[]; onDone: () => void }) {
  const qc = useQueryClient();
  const orders = useMemo(
    () => [...new Map(sales.filter((s) => !s.cancelled && s.orderNumber).map((s) => [`${s.retailerCode}|${s.orderNumber}`, { retailerCode: s.retailerCode, orderNumber: s.orderNumber! }])).values()],
    [sales],
  );
  const lines = useQuery({ queryKey: ['supplier-lines', orders.map((o) => `${o.retailerCode}|${o.orderNumber}`).join(',')], queryFn: () => api.supplierLines(orders), enabled: orders.length > 0 });
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [text, setText] = useState<string | null>(null);
  const [mark, setMark] = useState(true);
  const [copied, setCopied] = useState(false);
  const message = text ?? (lines.data ? buildWhatsappOrder(lines.data) : '');
  const noDate = (lines.data ?? []).filter((l) => !l.deadline).length;

  // Al elegir un proveedor ya usado, su número
  useEffect(() => {
    const p = savedPhones()[name.trim().toLowerCase()];
    if (p) setPhone(p);
  }, [name]);

  const sent = useMutation({
    mutationFn: () => api.markSentWhatsapp(orders, name.trim()),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['sales'] }),
  });
  const remember = () => {
    try {
      if (name.trim() && phone.trim()) localStorage.setItem(PHONES_KEY, JSON.stringify({ ...savedPhones(), [name.trim().toLowerCase()]: phone.trim() }));
    } catch {
      /* sin recordar el número */
    }
    if (mark && name.trim() && !sent.isSuccess && !sent.isPending) sent.mutate();
  };
  const openWhatsapp = () => {
    remember();
    window.open(`https://wa.me/${waPhone(phone)}?text=${encodeURIComponent(message)}`, '_blank', 'noopener');
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* el navegador no dejó copiar: queda el texto para copiarlo a mano */
    }
    remember();
  };

  if (lines.isLoading) return <Loading />;
  return (
    <div className="space-y-3 text-sm">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="text-xs text-muted">Proveedor</span>
          <input list="proveedores-wsp" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nombre del proveedor" className={`mt-1 ${inputCls}`} />
          <datalist id="proveedores-wsp">
            {suppliers.map((s) => (
              <option key={s.id} value={s.name} />
            ))}
          </datalist>
        </label>
        <label className="block">
          <span className="text-xs text-muted">WhatsApp del proveedor (opcional)</span>
          <input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="+56 9 1234 5678" className={`mt-1 ${inputCls}`} />
        </label>
      </div>

      <label className="block">
        <span className="flex items-center justify-between text-xs text-muted">
          Mensaje
          {text !== null && (
            <button type="button" onClick={() => setText(null)} className="font-medium text-brand-700 hover:underline">
              Volver a armarlo
            </button>
          )}
        </span>
        <textarea
          value={message}
          onChange={(e) => setText(e.target.value)}
          rows={Math.min(12, Math.max(4, message.split('\n').length + 1))}
          className="mt-1 w-full rounded-xl border border-line bg-[#f0fdf4] px-3 py-2.5 font-medium leading-relaxed outline-none focus:border-brand-500"
        />
      </label>
      <p className="text-xs text-muted">
        La fecha es un día antes de la fecha límite de despacho. Se suman las unidades del mismo producto para el mismo día. Puedes editar el mensaje antes de
        enviarlo.
        {noDate > 0 && ` ${noDate} ${noDate === 1 ? 'producto no tiene' : 'productos no tienen'} fecha de despacho: va "lo antes posible".`}
      </p>

      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={mark} onChange={(e) => setMark(e.target.checked)} className="accent-brand-600" />
        Marcar {orders.length === 1 ? 'la venta como enviada' : `las ${orders.length} ventas como enviadas`}
        {name.trim() ? ` a ${name.trim()}` : ''}
      </label>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
        {sent.isSuccess && <span className="mr-auto text-xs text-money-700">Quedaron como enviadas a {sent.data.supplier}.</span>}
        <Button variant="secondary" onClick={copy} disabled={!message.trim() || (mark && !name.trim())}>
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />} {copied ? 'Copiado' : 'Copiar mensaje'}
        </Button>
        <Button onClick={openWhatsapp} disabled={!message.trim() || (mark && !name.trim())} className="bg-[#1fa855] hover:bg-[#178a45]">
          <MessageCircle className="size-4" /> Abrir WhatsApp
        </Button>
        {sent.isSuccess && (
          <Button variant="secondary" onClick={onDone}>
            Listo
          </Button>
        )}
      </div>
      {mark && !name.trim() && <p className="text-right text-xs text-sun-700">Escribe el nombre del proveedor para marcarlas como enviadas.</p>}
      <ErrorBox error={lines.error ?? sent.error} />
    </div>
  );
}
