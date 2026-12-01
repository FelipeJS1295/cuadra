'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useSession } from './session';
import { Button, ErrorBox, Modal } from './ui';

const plain = (v: string) => v.replace(/[.\s-]/g, '').toUpperCase();

/** El SII trajo la factura sin razón social: el "nombre" quedó vacío o es el mismo RUT */
export const hasNoName = (name: string | null | undefined, rut: string | null | undefined) =>
  !name?.trim() || (!!rut && plain(name) === plain(rut)) || /^[\d.\s-]+[\dkK]?$/.test(name.trim());

/**
 * Nombre del proveedor. Si solo tiene RUT, muestra "Sin nombre" con su RUT y permite escribirlo:
 * queda en el proveedor (por su RUT), para todas sus facturas y las que lleguen del SII.
 */
export function SupplierName({
  name,
  rut,
  className = 'font-medium',
}: {
  name: string | null | undefined;
  rut: string | null | undefined;
  className?: string;
}) {
  const { canEdit } = useSession();
  const [open, setOpen] = useState(false);
  if (!hasNoName(name, rut) || !rut) return <span className={className}>{name}</span>;
  return (
    <>
      <span className={`${className} inline-flex flex-wrap items-center gap-x-1.5`}>
        <span className="text-muted italic">Sin nombre</span>
        <span className="text-xs font-normal text-muted">RUT {rut}</span>
        {canEdit && (
          <button
            type="button"
            onClick={(e) => {
              // No abrir la factura (la fila completa es un enlace)
              e.stopPropagation();
              setOpen(true);
            }}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-brand-700 hover:bg-brand-50"
          >
            <Pencil className="size-3" /> Poner nombre
          </button>
        )}
      </span>
      {open && <NameSupplier rut={rut} onClose={() => setOpen(false)} />}
    </>
  );
}

function NameSupplier({ rut, onClose }: { rut: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const save = useMutation({
    mutationFn: () => api.nameSupplier(rut, name.trim()),
    onSuccess: () => {
      for (const k of ['invoices', 'invoice', 'sii-purchases', 'suppliers']) qc.invalidateQueries({ queryKey: [k] });
      onClose();
    },
  });
  return (
    <div onClick={(e) => e.stopPropagation()}>
      <Modal
        title="Nombre del proveedor"
        intro={`El SII trajo sus facturas solo con el RUT ${rut}. El nombre queda para todas sus facturas, también las que lleguen después.`}
        onClose={onClose}
        footer={
          <>
            <Button variant="secondary" onClick={onClose}>
              Cancelar
            </Button>
            <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!name.trim()}>
              Guardar nombre
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) save.mutate();
          }}
        >
          <label className="block text-sm">
            <span className="text-xs text-muted">Razón social o nombre</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoFocus
              maxLength={200}
              placeholder="Ej. Muebles del Sur SpA"
              className="mt-1 h-10 w-full rounded-lg border border-line bg-white px-3 text-sm outline-none focus:border-brand-500"
            />
          </label>
        </form>
        <ErrorBox error={save.error} />
      </Modal>
    </div>
  );
}
