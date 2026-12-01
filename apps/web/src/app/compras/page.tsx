'use client';

import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, CloudDownload, Plus, Receipt, Truck, Wallet } from 'lucide-react';
import { useMemo, useState } from 'react';
import { AssignDialog, InvoiceDetail, SiiImportDialog } from '@/components/purchases';
import { SupplierName } from '@/components/supplier-name';
import { useSession } from '@/components/session';
import { BigNumber, Button, Card, clp, Empty, ErrorBox, Loading, Page, Pill, shortDate, Tabs, td, th } from '@/components/ui';
import { api, type PurchaseInvoice } from '@/lib/api';
import { cn } from '@/lib/cn';

const STATUS = {
  PENDIENTE: { label: 'Por pagar', tone: 'rojo' as const },
  PARCIAL: { label: 'Abonada', tone: 'ambar' as const },
  PAGADA: { label: 'Pagada', tone: 'verde' as const },
  NOTA_CREDITO: { label: 'Nota de crédito', tone: 'azul' as const },
};

export default function PurchasesPage() {
  const { canEdit, isFactory } = useSession();
  const invoices = useQuery({ queryKey: ['invoices'], queryFn: api.listInvoices });
  const sii = useQuery({ queryKey: ['sii-status'], queryFn: api.siiStatus, staleTime: 300_000 });
  const [tab, setTab] = useState<'pagar' | 'todas' | 'proveedores'>('pagar');
  /** Proveedor elegido en "Por proveedor": se ven todas sus facturas */
  const [supplierId, setSupplierId] = useState<string | null>(null);
  const [open, setOpen] = useState<PurchaseInvoice | null>(null);
  const [assign, setAssign] = useState<{ invoice: PurchaseInvoice | null } | null>(null);
  const [siiOpen, setSiiOpen] = useState(false);
  const all = invoices.data ?? [];
  const rows = useMemo(
    () => (tab === 'pagar' ? all.filter((i) => i.balance > 0) : tab === 'proveedores' ? all.filter((i) => i.supplierId === supplierId) : all),
    [all, tab, supplierId],
  );
  // Resumen por proveedor: facturas, total, pagado y deuda (más deuda primero)
  const suppliers = useMemo(() => {
    const m = new Map<string, { id: string; name: string; rut: string | null; invoices: number; unpaid: number; total: number; paid: number; balance: number; last: string }>();
    for (const i of all) {
      const e = m.get(i.supplierId) ?? { id: i.supplierId, name: i.supplier, rut: i.supplierRut, invoices: 0, unpaid: 0, total: 0, paid: 0, balance: 0, last: '' };
      e.invoices++;
      if (i.balance > 0) e.unpaid++;
      e.total += i.total;
      e.paid += i.paid;
      e.balance += i.balance;
      if (i.issueDate > e.last) e.last = i.issueDate;
      m.set(i.supplierId, e);
    }
    return [...m.values()].sort((a, b) => b.balance - a.balance || a.name.localeCompare(b.name, 'es'));
  }, [all]);
  const chosen = supplierId ? suppliers.find((x) => x.id === supplierId) ?? null : null;
  const openSupplier = (id: string) => {
    setTab('proveedores');
    setSupplierId(id);
  };
  const bySupplier = useMemo(() => {
    const m = new Map<string, { name: string; rut: string | null; balance: number }>();
    for (const i of all)
      if (i.balance > 0) {
        const e = m.get(i.supplierId) ?? { name: i.supplier, rut: i.supplierRut, balance: 0 };
        e.balance += i.balance;
        m.set(i.supplierId, e);
      }
    return [...m.entries()].sort((a, b) => b[1].balance - a[1].balance);
  }, [all]);

  return (
    <Page
      title="Compras"
      intro={
        isFactory
          ? 'Las facturas de tus proveedores de insumos: cuánto les debes y cuánto les pagaste.'
          : 'Las facturas de tus proveedores: cuánto les debes y a qué ventas corresponden.'
      }
      help={
        <>
          {isFactory ? (
            <p>Como fabricas, el costo de cada venta sale de la receta de insumos (en Productos), no de estas facturas. Aquí llevas lo que debes y pagas.</p>
          ) : (
            <p>Cada factura del proveedor se asigna a las ventas que cubre. Así Cuadra sabe cuánto te costó cada producto que vendiste.</p>
          )}
          <p>Si tienes el SII conectado, puedes traer las facturas solas desde el Registro de Compras.</p>
        </>
      }
      actions={
        canEdit && (
          <>
            {sii.data?.can.compras && (
              <Button variant="secondary" onClick={() => setSiiOpen(true)}>
                <CloudDownload className="size-4" /> Traer del SII
              </Button>
            )}
            {!isFactory && (
              <Button onClick={() => setAssign({ invoice: null })}>
                <Plus className="size-4" /> Agregar factura
              </Button>
            )}
          </>
        )
      }
    >
      <ErrorBox error={invoices.error} />
      {invoices.isLoading ? (
        <Loading />
      ) : (
        <>
          <div className="mb-6 grid gap-4 sm:grid-cols-3">
            <BigNumber
              label="Le debes a proveedores"
              value={clp(all.reduce((n, i) => n + Math.max(0, i.balance), 0))}
              sub={`${all.filter((i) => i.balance > 0).length} facturas por pagar`}
              icon={<Wallet className="size-4" />}
              tone="ambar"
            />
            <BigNumber label="Ya pagaste" value={clp(all.reduce((n, i) => n + i.paid, 0))} icon={<Receipt className="size-4" />} tone="verde" />
            <Card className="p-5">
              <p className="flex items-center gap-2 text-sm font-medium text-muted">
                <span className="grid size-8 place-items-center rounded-full bg-stone-100">
                  <Truck className="size-4" />
                </span>
                A quién le debes
              </p>
              <ul className="mt-3 space-y-1 text-sm">
                {bySupplier.length === 0 && <li className="text-muted">A nadie. ¡Al día!</li>}
                {bySupplier.slice(0, 4).map(([id, v]) => (
                  <li key={id}>
                    <button type="button" onClick={() => openSupplier(id)} className="flex w-full justify-between gap-2 rounded-md text-left hover:text-brand-700">
                      <span className="truncate">
                        <SupplierName name={v.name} rut={v.rut} className="" />
                      </span>
                      <span className="num font-medium">{clp(v.balance)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          </div>
          <div className="mb-4">
            <Tabs
              value={tab}
              onChange={(t) => {
                setTab(t);
                setSupplierId(null);
              }}
              items={[
                { id: 'pagar', label: 'Por pagar', count: all.filter((i) => i.balance > 0).length },
                { id: 'todas', label: 'Todas', count: all.length },
                { id: 'proveedores', label: 'Por proveedor', count: suppliers.length },
              ]}
            />
          </div>
          {tab === 'proveedores' && chosen && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <Button variant="secondary" size="sm" onClick={() => setSupplierId(null)}>
                  <ArrowLeft className="size-4" /> Todos los proveedores
                </Button>
                <div>
                  <p className="text-base">
                    <SupplierName name={chosen.name} rut={chosen.rut} className="font-semibold" />
                  </p>
                  <p className="text-xs text-muted">
                    {chosen.rut ? `RUT ${chosen.rut} · ` : ''}
                    {chosen.invoices} {chosen.invoices === 1 ? 'factura' : 'facturas'}
                    {chosen.unpaid ? ` · ${chosen.unpaid} por pagar` : ''}
                  </p>
                </div>
              </div>
              <div className="flex gap-6 text-right text-sm">
                <div>
                  <p className="text-xs text-muted">Facturado</p>
                  <p className="num font-medium">{clp(chosen.total)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted">Pagado</p>
                  <p className="num font-medium">{clp(chosen.paid)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted">Le debes</p>
                  <p className={cn('num text-lg font-semibold', chosen.balance > 0 ? 'text-berry-700' : 'text-money-700')}>{clp(chosen.balance)}</p>
                </div>
              </div>
            </div>
          )}
          <Card>
            {tab === 'proveedores' && !chosen ? (
              suppliers.length === 0 ? (
                <Empty icon={<Truck className="size-6" />} title="Aún no hay proveedores" text="Aparecen aquí al agregar o traer del SII sus facturas." />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="border-b border-line">
                      <tr>
                        <th className={th}>Proveedor</th>
                        <th className={cn(th, 'text-right')}>Facturas</th>
                        <th className={cn(th, 'text-right')}>Facturado</th>
                        <th className={cn(th, 'text-right')}>Pagado</th>
                        <th className={cn(th, 'text-right')}>Total deuda</th>
                        <th className={th} />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {suppliers.map((x) => (
                        <tr key={x.id} onClick={() => setSupplierId(x.id)} className="cursor-pointer hover:bg-stone-50">
                          <td className={td}>
                            <p>
                              <SupplierName name={x.name} rut={x.rut} />
                            </p>
                            <p className="text-xs text-muted">
                              {x.rut ? `RUT ${x.rut} · ` : ''}última {shortDate(x.last)}
                            </p>
                          </td>
                          <td className={cn(td, 'num text-right')}>
                            {x.invoices}
                            {x.unpaid ? <span className="block text-xs text-berry-700">{x.unpaid} por pagar</span> : null}
                          </td>
                          <td className={cn(td, 'num text-right')}>{clp(x.total)}</td>
                          <td className={cn(td, 'num text-right text-muted')}>{clp(x.paid)}</td>
                          <td className={cn(td, 'num text-right font-semibold', x.balance > 0 ? 'text-berry-700' : 'text-money-700')}>{clp(x.balance)}</td>
                          <td className={cn(td, 'w-8 text-muted')}>
                            <ChevronRight className="size-4" />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="border-t border-line">
                      <tr>
                        <td className={cn(td, 'font-medium')}>Total</td>
                        <td className={cn(td, 'num text-right')}>{suppliers.reduce((n, x) => n + x.invoices, 0)}</td>
                        <td className={cn(td, 'num text-right')}>{clp(suppliers.reduce((n, x) => n + x.total, 0))}</td>
                        <td className={cn(td, 'num text-right text-muted')}>{clp(suppliers.reduce((n, x) => n + x.paid, 0))}</td>
                        <td className={cn(td, 'num text-right font-semibold')}>{clp(suppliers.reduce((n, x) => n + x.balance, 0))}</td>
                        <td className={td} />
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )
            ) : rows.length === 0 ? (
              <Empty
                icon={<Receipt className="size-6" />}
                title={all.length ? 'No debes ninguna factura' : 'Aún no hay facturas'}
                text={all.length ? undefined : 'Agrega las facturas de tus proveedores para saber cuánto ganas en cada venta.'}
                action={canEdit && !all.length && <Button onClick={() => setAssign({ invoice: null })}>Agregar factura</Button>}
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b border-line">
                    <tr>
                      <th className={th}>Fecha</th>
                      <th className={th}>Proveedor</th>
                      <th className={cn(th, 'text-right')}>Total</th>
                      <th className={cn(th, 'text-right')}>Falta pagar</th>
                      <th className={th}>Estado</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {rows.map((i) => (
                      <tr key={i.id} onClick={() => setOpen(i)} className="cursor-pointer hover:bg-stone-50">
                        <td className={cn(td, 'text-muted')}>{shortDate(i.issueDate)}</td>
                        <td className={td}>
                          <p>
                            <SupplierName name={i.supplier} rut={i.supplierRut} />
                          </p>
                          <p className="text-xs text-muted">
                            N° {i.documentNumber}
                            {isFactory ? '' : ` · ${i.orders} ventas`}
                            {i.fromSii ? ' · del SII' : ''}
                          </p>
                        </td>
                        <td className={cn(td, 'num text-right')}>{clp(i.total)}</td>
                        <td className={cn(td, 'num text-right font-medium', i.balance > 0 && 'text-berry-700')}>{clp(i.balance)}</td>
                        <td className={td}>
                          <Pill tone={STATUS[i.status].tone}>{STATUS[i.status].label}</Pill>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
      {open && (
        <InvoiceDetail
          invoice={open}
          onClose={() => setOpen(null)}
          onAssign={() => {
            setAssign({ invoice: open });
            setOpen(null);
          }}
        />
      )}
      {assign && <AssignDialog invoice={assign.invoice} onClose={() => setAssign(null)} />}
      {siiOpen && <SiiImportDialog onClose={() => setSiiOpen(false)} />}
    </Page>
  );
}
