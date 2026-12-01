import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { CANCELLED_PATTERN, ORDER_STATE_INFO, orderStateOf, orderStateOfLines, PRICING_CHANNELS, type OrderState } from '@cuadra/shared';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { DRIZZLE, type Database } from '../database/database.module.js';
import { creditNotes, customerReceipts, deletedSales, retailApiOrders, retailers, salesRecords, settlementRecords } from '../database/schema/index.js';
import { NOT_FULFILLMENT_SQL, ReconciliationService, showsCustomerOrderId } from '../settlements/reconciliation.service.js';
import { SettingsService } from '../company/settings.service.js';
import { SettlementsService } from '../settlements/settlements.service.js';

/** IVA Chile */
const VAT_RATE = 1.19;
/** Parte de IVA que trae un monto con IVA: 119 -> 19 */
const vatOf = (gross: number) => gross - gross / VAT_RATE;

const LABELS: Record<string, string> = Object.fromEntries(PRICING_CHANNELS.map((c) => [c.code, c.label]));

/**
 * Una venta (orden) con su resultado:
 *   Total = Liquidación − Proveedor (con IVA) − IVA
 *   IVA   = IVA de la venta (boleta) − IVA de la compra (factura proveedor)
 *           − IVA de la comisión − IVA de los cargos de envío/logística
 */
/** Quién retira los despachos de cada retailer */
const COURIER: Record<string, string> = {
  WALMART: 'Bluexpress',
  FALABELLA: 'Bluexpress',
  HITES: 'Bluexpress',
  CENCOSUD: 'Starken',
  RIPLEY: 'Ripley',
  MERCADOLIBRE: 'Mercado Envíos',
};

/**
 * Quién retira: Paris informa el courier de cada sub-orden (STARKEN…); el resto, según el retailer.
 */
export function courierOf(code: string, carrier: string | null) {
  const c = (carrier ?? '').trim();
  // Ventas recibidas de un cliente de Cuadra: el courier lo informa el cliente
  if (code.startsWith('CLI-') && c) return c;
  // Tienda web propia: el transporte que se anotó en el pedido (o retiro en tienda)
  if (code === 'TIENDA') return c || 'Por definir';
  if (code === 'CENCOSUD' && c) {
    if (/blue/i.test(c)) return 'Bluexpress';
    return c.charAt(0).toUpperCase() + c.slice(1).toLowerCase();
  }
  return COURIER[code] ?? null;
}

export interface DispatchLine {
  /** Quién retira (Bluexpress, Starken, Ripley…) */
  courier: string;
  retailerCode: string;
  retailer: string;
  orderNumber: string | null;
  /** Fecha límite de despacho (AAAA-MM-DD); null si el retailer no la informa */
  date: string | null;
  /** Nombre propio (SKU padre/color) si se asignó; si no, el del retailer */
  product: string;
  parentSku: string | null;
  sku: string | null;
  quantity: number;
  state: OrderState;
}

export interface SaleWithMargin {
  key: string;
  /** Código del retailer en la base (para guardar la boleta) */
  retailerCode: string;
  retailer: string;
  orderNumber: string | null;
  /** N° de orden para mostrar (Walmart: el del cliente, solo números, no la PO "P…") */
  orderLabel: string | null;
  orderDate: string | null;
  dispatchDeadline: string | null;
  /** Cuándo recibió el cliente (si el retailer lo informa) */
  deliveredAt: string | null;
  productName: string | null;
  /** Nombre como lo publica el retailer, cuando se le asignó un nombre propio por SKU padre/color */
  retailName: string | null;
  /** SKU padre/color asignado a los productos de la orden */
  parentSku: string | null;
  status: string | null;
  cancelled: boolean;
  /** API: llegó por la conexión con el retailer · ARCHIVO: se subió el reporte */
  source: 'API' | 'ARCHIVO' | 'CLIENTE';
  /** Empresa de Cuadra (proveedor) a la que se le envió esta venta */
  sentToSupplier: string | null;
  /** Cliente (razón social si pidió factura) y su RUT */
  customer: string | null;
  customerRut: string | null;
  /** Documento que corresponde: FACTURA si el cliente la pidió, si no BOLETA */
  documentRequested: 'BOLETA' | 'FACTURA';
  /**
   * Costo del producto, sin IVA:
   *  FACTURA  según la factura del proveedor asignada
   *  ESTIMADO según el costo del producto en Productos
   *  null     sin factura ni costo cargado
   */
  cost: number | null;
  costSource: 'FACTURA' | 'RECETA' | 'ESTIMADO' | null;
  /** Costo con IVA (lo que se le paga al proveedor) */
  costGross: number | null;
  /** Estado global de la orden (ver @cuadra/shared order-status) */
  state: OrderState;
  /** Estado tal como lo informa el retailer (si las líneas difieren, todos separados por " / ") */
  statusRaw: string | null;
  /** Envío que pagó el cliente (con IVA) */
  shippingPrice: number;
  /** Precio de venta + envío (con IVA) */
  saleTotal: number | null;
  /**
   * Liquidación: lo que el retailer se queda de la venta (comisión, envío, logística, otros),
   * con IVA = venta + envío − lo que deposita. Estimada con la comisión del contrato si aún no paga.
   */
  settlementCharges: number | null;
  settlementEstimated: boolean;
  /** IVA a pagar = IVA de la venta − IVA del costo − IVA de la liquidación */
  vatToPay: number | null;
  /** Utilidad = venta − costo − IVA a pagar − liquidación */
  utility: number | null;
  /** true si algún número de la utilidad es estimado (falta liquidación o factura del proveedor) */
  utilityEstimated: boolean;
  /** Lo que pagó el cliente por el producto (con IVA) */
  salePrice: number | null;
  /** Boleta al cliente final (producto + envío, con IVA). null = aún no se ingresa */
  receipt: {
    id: string;
    number: string;
    totalGross: number;
    /** REGISTRADA (a mano) · EMITIENDO · EMITIDA (desde el sistema, con PDF) · REVISAR · BORRADOR (factura en MIPYME) */
    status: string;
    /** 39 boleta · 33 factura */
    documentType: number;
    /** Fecha de emisión en el SII (AAAA-MM-DD); null si se anotó a mano */
    issuedAt: string | null;
    /** Total de notas de crédito emitidas/anotadas sobre la boleta (con IVA) */
    creditNotes: number;
    /** Notas en borrador (falta firmarlas en el Portal MIPYME) */
    draftCreditNotes: number;
    /** Envío al portal del retailer (Paris): ENVIADA · ERROR · null si no se ha enviado */
    retailStatus: string | null;
    retailMessage: string | null;
  } | null;
  /** Neto que pagó el retailer en la liquidación. null = aún no paga */
  settlementNet: number | null;
  /** Comisión cobrada por el retailer (negativa, con IVA) */
  commission: number | null;
  /** Cargos de envío y logística de la liquidación (negativos, con IVA) */
  shippingCharges: number | null;
  /** Facturas del proveedor: con IVA y sin IVA. null = sin factura */
  supplierGross: number | null;
  supplierNet: number | null;
  /** Detalle del IVA (montos positivos) */
  vatSale: number | null;
  vatPurchase: number;
  vatCommission: number;
  vatShipping: number;
  /** IVA a pagar = venta − compra − comisión − envío */
  vat: number | null;
  /** null hasta tener liquidación y factura del proveedor */
  total: number | null;
  /** Total sobre el precio de venta (%) */
  marginPct: number | null;
}

/** Datos para emitir la boleta o factura de una orden en el SII */
export interface CustomerData {
  orderNumber: string;
  documentType: 'BOLETA' | 'FACTURA';
  customer: { name: string | null; rut: string | null; email: string | null };
  shipping: { name: string | null; address: string | null; commune: string | null; region: string | null };
  /** Solo si el cliente pidió factura */
  billing: { legalName: string | null; rut: string | null; activity: string | null; address: string | null } | null;
  /** Productos de la orden (con IVA y neto) */
  lines: { productName: string | null; quantity: number; amountGross: number; amountNet: number }[];
  /** Con IVA */
  productTotal: number;
  shippingTotal: number;
  /** Producto + envío, con IVA */
  total: number;
  totalNet: number;
  totalVat: number;
}

type SaleGroup = {
  retailer_code: string;
  retailer_name: string;
  fulfillment: boolean;
  order_number: string | null;
  order_id: string | null;
  order_date: string | null;
  dispatch_deadline: string | null;
  delivered_at: string | null;
  product_name: string | null;
  /** Nombre como lo publica el retailer, si se le asignó un nombre propio (SKU padre/color) */
  retail_name: string | null;
  parent_sku: string | null;
  status: string | null;
  cancelled: boolean;
  /** La orden llegó por la API del retailer (no por archivo) */
  from_api: boolean;
  from_client: boolean;
  sent_to_supplier: string | null;
  /** Respaldo si la orden no está en ninguna conciliación (con IVA) */
  sale_price: number | null;
  shipping_price: number | null;
  statuses: (string | null)[] | null;
  customer_name: string | null;
  customer_rut: string | null;
  wants_invoice: boolean;
  est_cost: number | null;
  cost_missing: boolean;
  all_recipe: boolean;
  commission_pct: number | null;
  receipt_id: string | null;
  receipt_number: string | null;
  receipt_total: number | null;
  receipt_status: string | null;
  receipt_type: number | null;
  receipt_issued_at: string | null;
  receipt_retail_status: string | null;
  receipt_retail_message: string | null;
  nc_valid: number;
  nc_draft: number;
};

interface Money {
  salePrice: number;
  settlementNet: number;
  paid: boolean;
  commission: number;
  shippingCharges: number;
  supplierNet: number;
  supplierGross: number;
  hasDocuments: boolean;
}

/** Hasta cuántas órdenes se muestran (las más recientes) */
const LIMIT = 500;

@Injectable()
export class SalesService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly settlements: SettlementsService,
    private readonly reconciliation: ReconciliationService,
    private readonly settings: SettingsService,
  ) {}

  /** Ventas agrupadas por orden, con lo liquidado, lo pagado al proveedor, el IVA y el total */
  async listWithMargin(limit = LIMIT, range?: { from: string; to: string }): Promise<SaleWithMargin[]> {
    // Fabricante: el costo sale de la receta de insumos, no de facturas de proveedor
    const fab = (await this.settings.businessMode()) === 'FABRICANTE';
    // Rango de fechas de la orden (AAAA-MM-DD, ambos incluidos)
    const having = range ? sql`having min(s.order_date)::date between ${range.from}::date and ${range.to}::date` : sql``;
    const [{ rows: groups }, money] = await Promise.all([
      this.db.execute<SaleGroup>(sql`
        select
          r.code as retailer_code,
          r.name as retailer_name,
          not (${sql.raw(NOT_FULFILLMENT_SQL.replace(/fulfillment/g, 's.fulfillment'))}) as fulfillment,
          s.order_number,
          min(s.order_id) as order_id,
          min(s.order_date)::text as order_date,
          min(s.dispatch_deadline)::text as dispatch_deadline,
          max(s.delivered_at)::text as delivered_at,
          -- Nombre propio del SKU (SKU padre/color) si se le asignó; si no, el del retailer
          string_agg(distinct coalesce(sn.name, s.product_name), ' + ') as product_name,
          case when bool_or(sn.name is not null) then string_agg(distinct s.product_name, ' + ') end as retail_name,
          string_agg(distinct sn.parent_sku, ' + ') as parent_sku,
          string_agg(distinct s.status, ' / ') as status,
          array_agg(s.status) as statuses,
          bool_and(coalesce(s.status, '') ~* ${CANCELLED_PATTERN}) as cancelled,
          round(sum(coalesce(s.shipping_cost, 0)
            * case when s.amounts_include_tax then 1 else ${sql.raw(String(VAT_RATE))} end))::float8 as shipping_price,
          bool_or(coalesce(s.raw->>'__origen', '') = 'API') as from_api,
          bool_or(coalesce(s.raw->>'__origen', '') = 'CUADRA') as from_client,
          min(s.sent_to_supplier) as sent_to_supplier,
          coalesce(min(nullif(trim(s.billing_legal_name), '')), min(nullif(trim(s.customer_name), '')), min(nullif(trim(s.shipping_name), ''))) as customer_name,
          coalesce(min(nullif(trim(s.billing_tax_id), '')), min(nullif(trim(s.customer_document), ''))) as customer_rut,
          bool_or(coalesce(s.document_type, '') ilike '%factura%' or coalesce(s.billing_tax_id, '') <> '') as wants_invoice,
          -- Costo estimado: el costo (neto) del producto en Productos
          sum(pc.cost * s.quantity)::float8 as est_cost,
          bool_or(pc.cost is null) as cost_missing,
          bool_and(coalesce(pc.has_recipe, false)) as all_recipe,
          max(r.commission_pct)::float8 as commission_pct,
          round(sum(coalesce(s.paid_price, s.unit_price, 0) * s.quantity
            * case when s.amounts_include_tax then 1 else ${sql.raw(String(VAT_RATE))} end))::float8 as sale_price,
          min(cr.id::text) as receipt_id,
          min(cr.receipt_number) as receipt_number,
          min(cr.total_gross)::float8 as receipt_total,
          min(cr.status) as receipt_status,
          min(cr.document_type) as receipt_type,
          min(cr.issued_at)::text as receipt_issued_at,
          min(cr.retail_status) as receipt_retail_status,
          min(cr.retail_message) as receipt_retail_message,
          -- Notas de crédito: emitidas/anotadas (rebajan la boleta) y borradores sin firmar
          max((select coalesce(sum(n.amount_gross), 0) from credit_notes n
            where n.retailer_id = s.retailer_id and n.order_number = s.order_number
              and n.status in ('EMITIDA', 'REGISTRADA')))::float8 as nc_valid,
          max((select count(*) from credit_notes n
            where n.retailer_id = s.retailer_id and n.order_number = s.order_number
              and n.status = 'BORRADOR'))::int as nc_draft
        from sales_records s
        join retailers r on r.id = s.retailer_id
        left join customer_receipts cr on cr.retailer_id = s.retailer_id and cr.order_number = s.order_number
        left join retail_sku_names sn on sn.provider = r.code and sn.seller_sku = upper(s.seller_sku)
        -- Producto del catálogo del retailer -> producto con costo (por SKU, o por nombre si no trae SKU)
        left join lateral (
          select nullif(p.provisional_cost, 0) as cost,
            exists (select 1 from product_supplies ps where ps.product_id = p.id) as has_recipe
          from retailer_products rp
          join products p on p.id = rp.product_id
          where rp.retailer_id = s.retailer_id
            and (upper(rp.seller_sku) = upper(s.seller_sku)
              or (s.seller_sku is null and lower(trim(rp.name)) = lower(trim(s.product_name))))
          order by (p.provisional_cost > 0) desc
          limit 1
        ) pc on true
        group by 1, 2, 3, 4
        ${having}
        order by min(s.order_date) desc nulls last, s.order_number desc
        limit ${limit}
      `),
      this.moneyByOrder(),
    ]);

    return groups.map((g) => {
      const state = orderStateOfLines(g.statuses ?? []);
      g.cancelled = state === 'CANCELADA';
      const label = LABELS[g.retailer_code] ?? g.retailer_name;
      const m = money.get(`${g.retailer_code}|${g.order_number}`);
      const salePrice = g.cancelled ? 0 : (m?.salePrice ?? g.sale_price);
      const settlementNet = m?.paid && !(g.cancelled && m.settlementNet === 0) ? m.settlementNet : null;
      const supplierGross = !fab && m?.hasDocuments ? m.supplierGross : null;
      const supplierNet = !fab && m?.hasDocuments ? m.supplierNet : null;
      const commission = m?.paid ? m.commission : null;
      const shippingCharges = m?.paid ? m.shippingCharges : null;

      // IVA débito: el de la boleta (producto + envío); sin boleta, el del precio de venta + envío.
      // Orden cancelada: no hay venta ni IVA
      // Las notas de crédito rebajan la boleta (y su IVA)
      const vatBase = g.receipt_total !== null ? g.receipt_total - (g.nc_valid ?? 0) : salePrice !== null ? salePrice + (g.shipping_price ?? 0) : null;
      const vatSale = vatBase !== null && !g.cancelled ? vatOf(vatBase) : null;
      const vatPurchase = supplierGross !== null && supplierNet !== null ? supplierGross - supplierNet : 0;
      // La comisión viene negativa (es un cobro): su IVA es crédito a favor
      const vatCommission = commission !== null ? vatOf(-commission) : 0;
      // Cargos de envío/logística facturados por el retailer: también crédito
      const vatShipping = shippingCharges !== null ? vatOf(-shippingCharges) : 0;
      let vat = vatSale !== null ? vatSale - vatPurchase - vatCommission - vatShipping : null;

      let total = !g.cancelled && settlementNet !== null && supplierGross !== null && vat !== null ? settlementNet - supplierGross - vat : null;

      // Costo: el de la factura del proveedor; si no hay, el del producto (Productos guarda el neto)
      const estCost = !g.cost_missing && g.est_cost ? g.est_cost : null;
      const cost = supplierNet !== null ? supplierNet : estCost;
      const costGross = supplierGross !== null ? supplierGross : estCost !== null ? estCost * VAT_RATE : null;
      const costSource =
        supplierNet !== null ? ('FACTURA' as const) : estCost !== null ? (fab && g.all_recipe ? ('RECETA' as const) : ('ESTIMADO' as const)) : null;

      // Venta + envío que pagó el cliente
      const shippingPrice = g.cancelled ? 0 : (g.shipping_price ?? 0);
      const saleTotal = g.cancelled ? 0 : salePrice !== null ? salePrice + shippingPrice : null;

      // Liquidación: lo que se queda el retailer (real si ya pagó; si no, comisión del contrato + envío)
      let settlementCharges: number | null = null;
      let settlementEstimated = false;
      let vatCharges = vatCommission + vatShipping;
      if (g.cancelled) settlementCharges = 0;
      else if (settlementNet !== null && saleTotal !== null) settlementCharges = saleTotal - settlementNet;
      else if (saleTotal !== null && salePrice !== null) {
        const commissionEst = (salePrice * (g.commission_pct ?? 0)) / 100;
        // En la tienda propia el despacho lo cobra la empresa (no se lo queda un retailer)
        settlementCharges = commissionEst + (g.retailer_code === 'TIENDA' ? 0 : shippingPrice);
        vatCharges = vatOf(commissionEst);
        settlementEstimated = true;
      }

      // IVA a pagar: venta − costo − liquidación (con el costo estimado si aún no hay factura)
      const vatCost = costGross !== null ? vatOf(costGross) : 0;
      const vatToPay = g.cancelled ? 0 : vatSale !== null ? vatSale - vatCost - vatCharges : null;

      // Utilidad = venta − costo − IVA − liquidación
      const utility = g.cancelled
        ? 0
        : saleTotal !== null && costGross !== null && vatToPay !== null && settlementCharges !== null
          ? saleTotal - costGross - vatToPay - settlementCharges
          : null;
      // Revendedor: es estimada mientras falte la factura del proveedor. Fabricante: el costo es el de
      // los insumos, solo falta que el retailer pague
      const utilityEstimated = utility !== null && !g.cancelled && (settlementEstimated || (!fab && costSource !== 'FACTURA'));
      if (fab) {
        // Venta "lista" del fabricante: pagada por el retailer y con costo de insumos
        vat = vatToPay;
        total = !g.cancelled && settlementNet !== null && costGross !== null && vatToPay !== null ? settlementNet - costGross - vatToPay : null;
      }

      return {
        key: `${g.retailer_code}|${g.fulfillment ? 'F' : ''}|${g.order_number}`,
        retailerCode: g.retailer_code,
        retailer: g.fulfillment ? `${label} · Fulfillment` : label,
        orderNumber: g.order_number,
        orderLabel: showsCustomerOrderId(g.retailer_code) ? (g.order_id ?? g.order_number) : g.order_number,
        orderDate: g.order_date,
        dispatchDeadline: g.dispatch_deadline,
        deliveredAt: g.delivered_at,
        productName: g.product_name,
        retailName: g.retail_name,
        parentSku: g.parent_sku,
        status: g.status,
        state,
        statusRaw: g.status,
        cancelled: g.cancelled,
        source: g.from_client ? ('CLIENTE' as const) : g.from_api ? ('API' as const) : ('ARCHIVO' as const),
        sentToSupplier: g.sent_to_supplier,
        customer: g.customer_name,
        customerRut: g.customer_rut,
        documentRequested: g.wants_invoice ? ('FACTURA' as const) : ('BOLETA' as const),
        cost: round(cost),
        costGross: round(costGross),
        costSource,
        shippingPrice: Math.round(shippingPrice),
        saleTotal: round(saleTotal),
        settlementCharges: round(settlementCharges),
        settlementEstimated,
        vatToPay: round(vatToPay),
        utility: round(utility),
        utilityEstimated,
        salePrice: round(salePrice),
        receipt:
          g.receipt_id && g.receipt_number && g.receipt_total !== null
            ? {
                id: g.receipt_id,
                number: g.receipt_number,
                totalGross: Math.round(g.receipt_total),
                status: g.receipt_status ?? 'REGISTRADA',
                documentType: g.receipt_type ?? 39,
                issuedAt: g.receipt_issued_at,
                creditNotes: Math.round(g.nc_valid ?? 0),
                draftCreditNotes: g.nc_draft ?? 0,
                retailStatus: g.receipt_retail_status,
                retailMessage: g.receipt_retail_message,
              }
            : null,
        settlementNet: round(settlementNet),
        commission: round(commission),
        shippingCharges: round(shippingCharges),
        supplierGross: round(supplierGross),
        supplierNet: round(supplierNet),
        vatSale: round(vatSale),
        vatPurchase: Math.round(vatPurchase),
        vatCommission: Math.round(vatCommission),
        vatShipping: Math.round(vatShipping),
        vat: round(vat),
        total: round(total),
        marginPct: total !== null && salePrice ? (total / salePrice) * 100 : null,
      };
    });
  }

  /**
   * Maestra de despachos: productos por despachar (órdenes pendientes o en preparación de los
   * últimos 90 días, sin las Fulfillment que despacha el retailer), con quién los retira y la
   * fecha límite de despacho. Una fila por producto de cada orden.
   */
  async dispatchBoard(): Promise<DispatchLine[]> {
    const { rows } = await this.db.execute<{
      code: string;
      name: string;
      order_number: string | null;
      date: string | null;
      product: string | null;
      parent_sku: string | null;
      sku: string | null;
      quantity: number;
      status: string | null;
      carrier: string | null;
    }>(sql`
      select r.code, r.name, s.order_number, s.dispatch_deadline::text as date, s.carrier,
        coalesce(sn.name, s.product_name) as product, sn.parent_sku, s.seller_sku as sku, s.quantity, s.status
      from sales_records s
      join retailers r on r.id = s.retailer_id
      left join retail_sku_names sn on sn.provider = r.code and sn.seller_sku = upper(s.seller_sku)
      where s.order_date >= current_date - 90
        and ${sql.raw(NOT_FULFILLMENT_SQL.replace(/fulfillment/g, 's.fulfillment'))}
        and coalesce(s.status, '') !~* ${CANCELLED_PATTERN}
    `);
    return rows
      .map((r) => ({ ...r, state: orderStateOf(r.status) }))
      .filter((r) => r.state === 'PENDIENTE' || r.state === 'EN_PREPARACION')
      .map((r) => ({
        courier: courierOf(r.code, r.carrier) ?? LABELS[r.code] ?? r.name,
        retailerCode: r.code,
        retailer: LABELS[r.code] ?? r.name,
        orderNumber: r.order_number,
        date: r.date,
        product: (r.product ?? r.sku ?? 'Producto').trim(),
        parentSku: r.parent_sku,
        sku: r.sku,
        quantity: Number(r.quantity) || 1,
        state: r.state,
      }));
  }

  /**
   * Datos del cliente de una orden, para emitir la boleta o factura en el SII.
   * Montos con IVA (Walmart informa netos: se les suma el IVA).
   */
  async customerData(retailerCode: string, orderNumber: string, includeCancelled = false): Promise<CustomerData> {
    const { rows } = await this.db.execute<{
      product_name: string | null;
      quantity: number;
      amount: number;
      shipping: number;
      document_type: string | null;
      customer_name: string | null;
      customer_document: string | null;
      customer_email: string | null;
      shipping_name: string | null;
      shipping_address: string | null;
      shipping_commune: string | null;
      shipping_region: string | null;
      billing_legal_name: string | null;
      billing_tax_id: string | null;
      billing_activity: string | null;
      billing_address: string | null;
    }>(sql`
      select
        s.product_name,
        s.quantity,
        (coalesce(s.paid_price, s.unit_price, 0) * s.quantity
          * case when s.amounts_include_tax then 1 else ${sql.raw(String(VAT_RATE))} end)::float8 as amount,
        (coalesce(s.shipping_cost, 0)
          * case when s.amounts_include_tax then 1 else ${sql.raw(String(VAT_RATE))} end)::float8 as shipping,
        s.document_type, s.customer_name, s.customer_document, s.customer_email,
        s.shipping_name, s.shipping_address, s.shipping_commune, s.shipping_region,
        s.billing_legal_name, s.billing_tax_id, s.billing_activity, s.billing_address
      from sales_records s
      join retailers r on r.id = s.retailer_id
      where r.code = ${retailerCode.toUpperCase()} and s.order_number = ${orderNumber}
        and (${includeCancelled} or coalesce(s.status, '') !~* ${CANCELLED_PATTERN})
      order by s.external_item_id
    `);
    if (rows.length === 0) throw new NotFoundException('No se encontró la orden');

    // Datos del cliente: el primer valor no vacío de las líneas de la orden
    const first = <K extends keyof (typeof rows)[number]>(k: K) => rows.map((r) => r[k]).find((v) => v !== null && v !== '') ?? null;

    const billingTaxId = first('billing_tax_id') as string | null;
    const docType = String(first('document_type') ?? '').toUpperCase();
    const productTotal = Math.round(rows.reduce((n, r) => n + r.amount, 0));
    let shippingTotal = Math.round(rows.reduce((n, r) => n + r.shipping, 0));
    // Si la venta no trae el envío (algunos reportes no lo informan), se toma de la liquidación:
    // el retailer paga al vendedor lo que el cliente pagó por el envío
    if (shippingTotal === 0) shippingTotal = await this.settlementShipping(retailerCode, orderNumber);
    const total = productTotal + shippingTotal;

    return {
      orderNumber,
      documentType: docType.includes('FACTURA') || billingTaxId ? 'FACTURA' : 'BOLETA',
      customer: {
        name: first('customer_name') as string | null,
        rut: formatRut(first('customer_document') as string | null),
        email: first('customer_email') as string | null,
      },
      shipping: {
        name: first('shipping_name') as string | null,
        address: first('shipping_address') as string | null,
        commune: first('shipping_commune') as string | null,
        region: first('shipping_region') as string | null,
      },
      billing: billingTaxId
        ? {
            legalName: first('billing_legal_name') as string | null,
            rut: formatRut(billingTaxId),
            activity: first('billing_activity') as string | null,
            address: first('billing_address') as string | null,
          }
        : null,
      lines: rows.map((r) => ({
        productName: r.product_name,
        quantity: r.quantity,
        amountGross: Math.round(r.amount),
        amountNet: Math.round(r.amount / VAT_RATE),
      })),
      productTotal,
      shippingTotal,
      total,
      totalNet: Math.round(total / VAT_RATE),
      totalVat: total - Math.round(total / VAT_RATE),
    };
  }

  /**
   * Boleta al cliente final: una por orden. Si ya existe, se reemplaza.
   */
  async saveReceipt(input: { retailerCode: string; orderNumber: string; receiptNumber: string; totalGross: string }, userId: string | null) {
    const [retailer] = await this.db.select({ id: retailers.id }).from(retailers).where(eq(retailers.code, input.retailerCode.toUpperCase()));
    if (!retailer) throw new BadRequestException(`Retailer "${input.retailerCode}" no existe`);

    // Una boleta emitida desde el sistema no se cambia a mano
    const [current] = await this.db
      .select({ status: customerReceipts.status, number: customerReceipts.receiptNumber })
      .from(customerReceipts)
      .where(and(eq(customerReceipts.retailerId, retailer.id), eq(customerReceipts.orderNumber, input.orderNumber)));
    if (current && (current.status === 'EMITIDA' || current.status === 'EMITIENDO')) {
      throw new BadRequestException(`La boleta N° ${current.number} se emitió en el SII desde el sistema: no se puede editar`);
    }

    const [row] = await this.db
      .insert(customerReceipts)
      .values({
        retailerId: retailer.id,
        orderNumber: input.orderNumber,
        receiptNumber: input.receiptNumber,
        totalGross: input.totalGross,
        createdBy: userId,
      })
      .onConflictDoUpdate({
        target: [customerReceipts.retailerId, customerReceipts.orderNumber],
        // Al anotarla a mano (ej: después de revisar en el portal) queda REGISTRADA
        set: { receiptNumber: input.receiptNumber, totalGross: input.totalGross, status: 'REGISTRADA', siiResponse: null },
      })
      .returning({ id: customerReceipts.id });
    return row;
  }

  async deleteReceipt(id: string) {
    const [current] = await this.db
      .select({ status: customerReceipts.status, number: customerReceipts.receiptNumber })
      .from(customerReceipts)
      .where(eq(customerReceipts.id, id));
    if (current?.status === 'EMITIDA' || current?.status === 'EMITIENDO') {
      throw new BadRequestException(`La boleta N° ${current.number} está emitida en el SII: para dejarla sin efecto hay que anularla con una nota de crédito`);
    }
    const [row] = await this.db.delete(customerReceipts).where(eq(customerReceipts.id, id)).returning({ id: customerReceipts.id });
    if (!row) throw new NotFoundException('La boleta ya no existe');
    return { deleted: true };
  }

  /**
   * Productos de las órdenes elegidas, con su cantidad y fecha límite de despacho: para armar el
   * pedido por WhatsApp a un proveedor que no usa Cuadra. Sin las líneas canceladas.
   */
  async supplierLines(orders: { retailerCode: string; orderNumber: string }[]) {
    const out: { retailerCode: string; orderNumber: string; deadline: string | null; product: string; quantity: number }[] = [];
    for (const { retailerCode, orderNumber } of orders) {
      const { rows } = await this.db.execute<{ deadline: string | null; product: string | null; sku: string | null; quantity: number }>(sql`
        select s.dispatch_deadline::text as deadline, coalesce(sn.name, s.product_name) as product, s.seller_sku as sku, s.quantity
        from sales_records s
        join retailers r on r.id = s.retailer_id
        left join retail_sku_names sn on sn.provider = r.code and sn.seller_sku = upper(s.seller_sku)
        where r.code = ${retailerCode} and s.order_number = ${orderNumber} and coalesce(s.status, '') !~* ${CANCELLED_PATTERN}
      `);
      for (const r of rows)
        out.push({
          retailerCode,
          orderNumber,
          deadline: r.deadline?.slice(0, 10) ?? null,
          product: (r.product ?? r.sku ?? 'Producto').trim(),
          quantity: Number(r.quantity) || 1,
        });
    }
    return out;
  }

  /** Marca órdenes como enviadas a un proveedor por WhatsApp (sale "Enviada a …" en Ventas) */
  async markSentWhatsapp(orders: { retailerCode: string; orderNumber: string }[], supplier: string) {
    const name = `${supplier.replace(/\s+/g, ' ').trim().slice(0, 180)} (WhatsApp)`;
    let marked = 0;
    for (const { retailerCode, orderNumber } of orders) {
      const [r] = await this.db.select({ id: retailers.id }).from(retailers).where(eq(retailers.code, retailerCode));
      if (!r) continue;
      const res = await this.db
        .update(salesRecords)
        .set({ sentToSupplier: name, sentToSupplierAt: new Date() })
        .where(and(eq(salesRecords.retailerId, r.id), eq(salesRecords.orderNumber, orderNumber), sql`coalesce(${salesRecords.status}, '') !~* ${CANCELLED_PATTERN}`))
        .returning({ id: salesRecords.id });
      if (res.length) marked++;
    }
    return { marked, supplier: name };
  }

  /**
   * Cambia a mano el estado de órdenes que NO vienen por API (Hites y canales que se cargan por archivo):
   * el archivo no actualiza órdenes ya cargadas, así que el estado se lleva desde Cuadra.
   * Las líneas de API o de un cliente de Cuadra se saltan: su estado lo trae la sincronización.
   */
  async setStatus(
    orders: { retailerCode: string; orderNumber: string }[],
    state: Exclude<OrderState, 'OTRO'>,
    user: { id: string | null; name: string | null },
  ) {
    const label = ORDER_STATE_INFO[state].label;
    const updated: string[] = [];
    const skipped: { order: string; reason: string }[] = [];
    for (const { retailerCode, orderNumber } of orders) {
      const [r] = await this.db.select({ id: retailers.id, name: retailers.name }).from(retailers).where(eq(retailers.code, retailerCode));
      if (!r) {
        skipped.push({ order: `${retailerCode} ${orderNumber}`, reason: 'No se encontró el canal' });
        continue;
      }
      const name = `${r.name} ${orderNumber}`;
      const lines = await this.db
        .select({ id: salesRecords.id, status: salesRecords.status, raw: salesRecords.raw })
        .from(salesRecords)
        .where(and(eq(salesRecords.retailerId, r.id), eq(salesRecords.orderNumber, orderNumber)));
      if (!lines.length) {
        skipped.push({ order: name, reason: 'La venta ya no existe' });
        continue;
      }
      const origin = (l: (typeof lines)[number]) => String((l.raw as Record<string, unknown> | null)?.__origen ?? 'ARCHIVO');
      const own = lines.filter((l) => origin(l) !== 'API' && origin(l) !== 'CUADRA');
      if (!own.length) {
        skipped.push({
          order: name,
          reason: lines.some((l) => origin(l) === 'API')
            ? 'Viene por API: su estado se actualiza solo'
            : 'Es de un cliente de Cuadra: su estado lo pone el cliente',
        });
        continue;
      }
      for (const l of own) {
        const raw = (l.raw as Record<string, unknown> | null) ?? {};
        await this.db
          .update(salesRecords)
          .set({
            status: label,
            raw: {
              ...raw,
              // El estado que traía el archivo queda guardado, y quién lo cambió y cuándo
              __estadoArchivo: raw.__estadoArchivo ?? l.status ?? null,
              __estadoManual: { estado: state, por: user.name, el: new Date().toISOString() },
            },
          })
          .where(eq(salesRecords.id, l.id));
      }
      updated.push(name);
    }
    return { updated: updated.length, state, label, skipped };
  }

  /**
   * Elimina órdenes de Ventas (solo el dueño de la empresa): sus líneas, la orden traída por API,
   * su liquidación y la boleta aún no emitida. Queda registrada en "ventas eliminadas" para no
   * volver a traerla. No se elimina si tiene una boleta emitida en el SII o una nota de crédito
   * (son documentos tributarios: primero hay que anularlos).
   */
  async deleteOrders(orders: { retailerCode: string; orderNumber: string }[], user: { id: string | null; name: string | null }) {
    const deleted: string[] = [];
    const skipped: { order: string; reason: string }[] = [];
    for (const { retailerCode, orderNumber } of orders) {
      const label = `${retailerCode} ${orderNumber}`;
      const [r] = await this.db.select({ id: retailers.id, name: retailers.name }).from(retailers).where(eq(retailers.code, retailerCode));
      if (!r) {
        skipped.push({ order: label, reason: 'No se encontró el canal' });
        continue;
      }
      const lines = await this.db
        .select()
        .from(salesRecords)
        .where(and(eq(salesRecords.retailerId, r.id), eq(salesRecords.orderNumber, orderNumber)));
      if (!lines.length) {
        skipped.push({ order: `${r.name} ${orderNumber}`, reason: 'La venta ya no existe' });
        continue;
      }
      const [receipt] = await this.db
        .select({ status: customerReceipts.status, number: customerReceipts.receiptNumber })
        .from(customerReceipts)
        .where(and(eq(customerReceipts.retailerId, r.id), eq(customerReceipts.orderNumber, orderNumber)));
      if (receipt && (receipt.status === 'EMITIDA' || receipt.status === 'EMITIENDO')) {
        skipped.push({
          order: `${r.name} ${orderNumber}`,
          reason: `Tiene la boleta N° ${receipt.number} emitida en el SII: primero hay que anularla con una nota de crédito`,
        });
        continue;
      }
      const [nc] = await this.db
        .select({ id: creditNotes.id })
        .from(creditNotes)
        .where(and(eq(creditNotes.retailerId, r.id), eq(creditNotes.orderNumber, orderNumber)))
        .limit(1);
      if (nc) {
        skipped.push({ order: `${r.name} ${orderNumber}`, reason: 'Tiene una nota de crédito asociada' });
        continue;
      }

      // Todos los números con que el retailer identifica esta orden
      const itemIds = [...new Set(lines.map((l) => l.externalItemId))];
      const numbers = new Set<string>([orderNumber, ...lines.map((l) => l.orderId).filter((x): x is string => Boolean(x))]);
      const apiOrders = await this.db
        .select({
          id: retailApiOrders.id,
          externalId: retailApiOrders.externalId,
          orderNumber: retailApiOrders.orderNumber,
          customerOrderId: retailApiOrders.customerOrderId,
        })
        .from(retailApiOrders)
        .where(
          and(
            eq(retailApiOrders.provider, retailerCode),
            or(
              inArray(retailApiOrders.orderNumber, [...numbers]),
              inArray(retailApiOrders.customerOrderId, [...numbers]),
              inArray(retailApiOrders.externalId, [...numbers]),
            ),
          ),
        );
      for (const a of apiOrders) for (const n of [a.externalId, a.orderNumber, a.customerOrderId]) if (n) numbers.add(n);
      const nums = [...numbers];

      const summary = {
        canal: r.name,
        fecha: lines[0].orderDate,
        cliente: lines[0].billingLegalName || lines[0].customerName || lines[0].shippingName,
        estado: lines[0].status,
        origen: (lines[0].raw as Record<string, unknown> | null)?.__origen ?? 'ARCHIVO',
        productos: lines.map((l) => ({ sku: l.sellerSku, nombre: l.productName, cantidad: l.quantity, precio: l.paidPrice ?? l.unitPrice })),
      };

      await this.db.transaction(async (tx) => {
        await tx.delete(salesRecords).where(
          and(
            eq(salesRecords.retailerId, r.id),
            inArray(
              salesRecords.id,
              lines.map((l) => l.id),
            ),
          ),
        );
        if (apiOrders.length)
          await tx.delete(retailApiOrders).where(
            inArray(
              retailApiOrders.id,
              apiOrders.map((a) => a.id),
            ),
          ); // sus productos se borran en cascada
        await tx
          .delete(settlementRecords)
          .where(and(eq(settlementRecords.retailerId, r.id), or(inArray(settlementRecords.orderNumber, nums), inArray(settlementRecords.saleItemId, itemIds))));
        await tx.delete(customerReceipts).where(and(eq(customerReceipts.retailerId, r.id), eq(customerReceipts.orderNumber, orderNumber)));
        await tx
          .insert(deletedSales)
          .values({
            retailerId: r.id,
            orderNumber,
            otherNumbers: nums.filter((n) => n !== orderNumber),
            itemIds,
            summary,
            deletedBy: user.id,
            deletedByName: user.name,
          })
          .onConflictDoUpdate({
            target: [deletedSales.tenantId, deletedSales.retailerId, deletedSales.orderNumber],
            set: { otherNumbers: nums.filter((n) => n !== orderNumber), itemIds, summary, deletedBy: user.id, deletedByName: user.name, deletedAt: new Date() },
          });
      });
      deleted.push(`${r.name} ${orderNumber}`);
    }
    return { deleted: deleted.length, deletedOrders: deleted, skipped };
  }

  /** Ventas eliminadas (las más recientes primero) */
  async listDeleted() {
    const rows = await this.db
      .select({
        id: deletedSales.id,
        retailer: retailers.name,
        retailerCode: retailers.code,
        orderNumber: deletedSales.orderNumber,
        summary: deletedSales.summary,
        deletedByName: deletedSales.deletedByName,
        deletedAt: deletedSales.deletedAt,
      })
      .from(deletedSales)
      .innerJoin(retailers, eq(retailers.id, deletedSales.retailerId))
      .orderBy(desc(deletedSales.deletedAt))
      .limit(500);
    return rows.map((r) => ({ ...r, deletedAt: r.deletedAt.toISOString() }));
  }

  /** Quita una venta de la lista de eliminadas: la próxima sincronización o archivo la vuelve a traer */
  async allowDeleted(id: string) {
    const [row] = await this.db.delete(deletedSales).where(eq(deletedSales.id, id)).returning({ id: deletedSales.id });
    if (!row) throw new NotFoundException('Ya no está en la lista de eliminadas');
    return { allowed: true };
  }

  /**
   * Montos de cada orden sacados de la conciliación de cada retailer (así cuadran con
   * la página Conciliación). Si el retailer cruza por línea (Falabella), se suman las
   * líneas de la misma orden.
   */
  /**
   * Detalle de la liquidación de una orden: cada movimiento que el retailer pagó o descontó.
   * Se busca por N° de orden, N° secundario o id de línea (según cómo cruza cada retailer).
   */
  /** Envío pagado por el cliente según la liquidación de la orden (0 si no está liquidada) */
  private async settlementShipping(retailerCode: string, orderNumber: string) {
    const { rows } = await this.db.execute<{ shipping: number | null }>(sql`
      with sale as (
        select s.retailer_id, array_remove(array_agg(distinct s.order_number) || array_agg(distinct s.order_id) || array_agg(distinct s.external_item_id), null) as keys
        from sales_records s join retailers r on r.id = s.retailer_id
        where r.code = ${retailerCode.toUpperCase()} and s.order_number = ${orderNumber}
        group by s.retailer_id
      )
      select sum(st.amount_gross)::float8 as shipping
      from settlement_records st join sale on sale.retailer_id = st.retailer_id
      where st.kind = 'SHIPPING' and st.amount_gross > 0 and (st.sale_item_id = any(sale.keys) or st.order_number = any(sale.keys))
    `);
    return Math.max(0, Math.round(rows[0]?.shipping ?? 0));
  }

  async settlementDetail(retailerCode: string, orderNumber: string) {
    const { rows } = await this.db.execute<{
      kind: string;
      transaction_type: string | null;
      transaction_category: string | null;
      transaction_date: string | null;
      amount_gross: number;
      commission_pct: number | null;
      payment_status: string | null;
      statement_number: string | null;
    }>(sql`
      with sale as (
        select s.retailer_id, array_remove(array_agg(distinct s.order_number) || array_agg(distinct s.order_id) || array_agg(distinct s.external_item_id), null) as keys
        from sales_records s join retailers r on r.id = s.retailer_id
        where r.code = ${retailerCode.toUpperCase()} and s.order_number = ${orderNumber}
        group by s.retailer_id
      )
      select st.kind, st.transaction_type, st.transaction_category, st.transaction_date::text,
        st.amount_gross::float8, st.commission_pct::float8, st.payment_status, st.statement_number
      from settlement_records st join sale on sale.retailer_id = st.retailer_id
      where st.sale_item_id = any(sale.keys) or st.order_number = any(sale.keys)
      order by st.transaction_date, st.kind
    `);
    const product = rows.filter((r) => r.kind === 'PRODUCT_PAYMENT').reduce((n, r) => n + r.amount_gross, 0);
    const label = (r: (typeof rows)[number]) => {
      const a = r.amount_gross;
      switch (r.kind) {
        case 'PRODUCT_PAYMENT':
          return a >= 0 ? 'Producto' : 'Devolución del producto';
        case 'COMMISSION':
          return a <= 0 ? 'Comisión' : 'Devolución de comisión';
        case 'SHIPPING':
          return a >= 0 ? 'Envío pagado por el cliente' : 'Despacho';
        case 'LOGISTICS':
          return 'Logística';
        case 'PENALTY':
          return 'Multa';
        default:
          return r.transaction_type || r.transaction_category || 'Otro movimiento';
      }
    };
    const lines = rows.map((r) => ({
      kind: r.kind,
      label: label(r),
      detail: r.transaction_type,
      date: r.transaction_date,
      amount: Math.round(r.amount_gross),
      // % de la comisión sobre el producto (el que informa el retailer o el calculado)
      pct: r.kind === 'COMMISSION' ? (r.commission_pct ?? (product ? Math.round((Math.abs(r.amount_gross) / product) * 1000) / 10 : null)) : null,
      statement: r.statement_number,
      status: r.payment_status,
    }));
    const ORDER_OF = (l: { label: string }) =>
      ['Producto', 'Devolución del producto', 'Envío pagado por el cliente', 'Comisión', 'Devolución de comisión', 'Despacho', 'Logística', 'Multa'].indexOf(
        l.label,
      ) >>> 0;
    // Mismo concepto repetido (ej: dos cobros de despacho) se muestra sumado
    const merged = new Map<string, (typeof lines)[number]>();
    for (const l of lines) {
      const prev = merged.get(l.label);
      if (!prev) merged.set(l.label, { ...l });
      else {
        prev.amount += l.amount;
        if (l.kind === 'COMMISSION') prev.pct = product ? Math.round((Math.abs(prev.amount) / product) * 1000) / 10 : prev.pct;
      }
    }
    return {
      found: lines.length > 0,
      lines: [...merged.values()].sort((a, b) => ORDER_OF(a) - ORDER_OF(b)),
      total: Math.round(lines.reduce((n, l) => n + l.amount, 0)),
      statements: [...new Set(lines.map((l) => l.statement).filter(Boolean))] as string[],
    };
  }

  private async moneyByOrder(): Promise<Map<string, Money>> {
    const map = new Map<string, Money>();
    const options = this.settlements.availableRetailers();
    const results = await Promise.all(options.map((o) => this.reconciliation.reconcile(o.code).catch(() => null)));
    for (const data of results) {
      if (!data) continue;
      for (const r of data.rows) {
        // Solo filas con venta (no multas ni pagos sin venta)
        if (r.status === 'SIN_VENTA' || r.status === 'MULTA' || !r.orderNumber) continue;
        const key = `${data.retailerCode}|${r.orderNumber}`;
        const m = map.get(key) ?? {
          salePrice: 0,
          settlementNet: 0,
          paid: false,
          commission: 0,
          shippingCharges: 0,
          supplierNet: 0,
          supplierGross: 0,
          hasDocuments: false,
        };
        m.salePrice += r.salePrice ?? 0;
        if (r.productPaid !== null) {
          m.paid = true;
          m.settlementNet += r.net ?? 0;
          m.commission += r.commission ?? 0;
          m.shippingCharges += r.shippingCharges ?? 0;
        }
        for (const d of r.documents) {
          m.hasDocuments = true;
          m.supplierNet += d.amountNet;
          m.supplierGross += d.amountGross;
        }
        map.set(key, m);
      }
    }
    return map;
  }
}

/** "17396420K" -> "17.396.420-K" (si no parece RUT, se deja como viene) */
function formatRut(value: string | null): string | null {
  if (!value) return null;
  const clean = value.replace(/[^0-9kK]/g, '').toUpperCase();
  if (clean.length < 2 || !/^\d+[0-9K]$/.test(clean)) return value.trim();
  const body = clean.slice(0, -1);
  const dv = clean.slice(-1);
  return `${body.replace(/\B(?=(\d{3})+(?!\d))/g, '.')}-${dv}`;
}

const round = (n: number | null) => (n === null ? null : Math.round(n));
