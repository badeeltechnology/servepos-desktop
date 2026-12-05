import { getDb, saveDatabase } from '../database/schema'
import { getConfig, getAllReceiptConfig, getOrderItems, getOrderPayments, getSessionVoidedOrders, getSessionVoidedItems } from '../database/queries'
import { sendToPrinter, getPrinters, getPrintRoutes, PrinterConfig } from './printer'
import { generateReceipt, generateKot, generateWaiterCopy, generatePrepDoc, generateInvoice, generateVoidSlip, generateCloseShiftSlip, generateGuestShare, GuestShareData } from './templates'
import { processForPrinter } from './arabic-bitmap'
import { v4 as uuidv4 } from 'uuid'

// Get number of copies for a print type from config
function getCopyCount(printType: string): number {
  const config = getAllReceiptConfig()
  const key = `${printType}_copies`
  return Math.max(1, Math.min(5, parseInt(config[key] || '1')))
}

// Send data to printer multiple times based on copy count
async function sendWithCopies(printer: PrinterConfig, buffer: Buffer, copies: number): Promise<{ success: boolean; error?: string }> {
  if (copies <= 1) return sendToPrinter(printer, buffer)

  // For multiple copies, send all data as one job to avoid spooler conflicts
  const allCopies = Buffer.concat(Array(copies).fill(buffer))
  return sendToPrinter(printer, allCopies)
}

// Get next KOT number
async function getNextKotNumber(): Promise<number> {
  return getDb().request('nextKotNumber')
}

// Shared helper: lookup item info (Arabic name, descriptions) from items table
async function lookupItemInfo(db: any, itemCode: string): Promise<{ item_name_ar?: string; description?: string; description_ar?: string; item_group?: string; kitchen_station?: string }> {
  const stmt = db.prepare('SELECT item_name_ar, description, description_ar, item_group, kitchen_station FROM items WHERE item_code = ?')
  stmt.bind([itemCode])
  const info = (await stmt.step()) ? stmt.getAsObject() as any : {}
  stmt.free()
  return info
}

// Resolve the human actor for a print action.
// Since all staff share one ERPNext login, the real identity lives on the open
// shift (sessions.user_name) or on the order itself (cashier_name / waiter_name).
async function resolveActor(orderId: string, explicit?: string): Promise<string> {
  if (explicit && explicit.trim()) return explicit.trim()
  const db = getDb()
  // Prefer the cashier recorded on the order (set at createOrder time).
  const ordStmt = db.prepare('SELECT cashier_name, waiter_name FROM orders WHERE id = ?')
  ordStmt.bind([orderId])
  if (await ordStmt.step()) {
    const row = ordStmt.getAsObject() as any
    ordStmt.free()
    if (row.cashier_name) return row.cashier_name
    if (row.waiter_name) return row.waiter_name
  } else {
    ordStmt.free()
  }
  // Fallback: the user on the currently open shift.
  const sessStmt = db.prepare("SELECT user_name FROM sessions WHERE status = 'Open' ORDER BY opened_at DESC LIMIT 1")
  if (await sessStmt.step()) {
    const s = sessStmt.getAsObject() as any
    sessStmt.free()
    if (s.user_name) return s.user_name
  } else {
    sessStmt.free()
  }
  return 'system'
}

// Log print action.
// `source` identifies what triggered the print:
//   'auto'      — triggered automatically by the system (waiter order accept, ready-to-serve poll)
//   'manual'    — user clicked a print button in the UI
//   'reprint'   — user re-triggered a print that was already done
//   'amendment' — amendment KOT printed after order edit
// `actorName` is the human who triggered it; resolved from session/order if omitted.
async function logPrint(orderId: string, printType: string, printerId: string, success: boolean, error?: string, source: string = 'manual', actorName?: string): Promise<void> {
  const db = getDb()
  const actor = await resolveActor(orderId, actorName)
  await db.run(
    'INSERT INTO print_log (id, order_id, print_type, printer_id, status, error, source, actor_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [uuidv4(), orderId, printType, printerId, success ? 'success' : 'failed', error || null, source, actor]
  )
  await saveDatabase()
}

export async function printReceipt(orderId: string): Promise<{ success: boolean; error?: string }> {
  const db = getDb()

  // Get order
  const orderStmt = db.prepare('SELECT * FROM orders WHERE id = ?')
  orderStmt.bind([orderId])
  if (!(await orderStmt.step())) { orderStmt.free(); return { success: false, error: 'Order not found' } }
  const order = orderStmt.getAsObject() as any
  orderStmt.free()

  // Get order items
  const items = await getOrderItems(orderId)
  const payments = await getOrderPayments(orderId)

  // Get receipt printer
  const routes = await getPrintRoutes()
  const receiptRoute = routes.find((r) => r.print_type === 'receipt')
  if (!receiptRoute) return { success: false, error: 'No receipt printer configured' }

  const printers = await getPrinters()
  const printer = printers.find((p) => p.id === receiptRoute.printer_id)
  if (!printer) return { success: false, error: 'Receipt printer not found' }

  const config = getAllReceiptConfig()
  const taxEnabled = config.tax_enabled === '1'
  const taxRate = taxEnabled ? parseFloat(config.tax_rate || '0') : 0
  const taxLabel = config.tax_label || 'VAT'

  const totalPaid = payments.reduce((sum: number, p: any) => sum + p.amount, 0)

  // Compute subtotal from actual items (source of truth) to avoid cart/DB drift
  const itemsSubtotal = items.reduce((sum: number, item: any) => sum + item.amount, 0)
  const subtotal = itemsSubtotal || order.subtotal || 0
  const discPct = order.discount_percent || 0
  const discAmt = order.discount_amount || 0
  const totalDiscount = subtotal * (discPct / 100) + discAmt
  const afterDiscount = Math.max(0, subtotal - totalDiscount)
  const computedTax = afterDiscount * (taxRate / 100)
  const computedGrandTotal = Math.max(0, afterDiscount + computedTax)

  const receiptData = {
    orderNumber: order.order_number,
    orderType: order.order_type,
    tableName: order.table_name,
    guests: order.guests,
    cashierName: order.cashier_name || '',
    waiterName: order.waiter_name || undefined,
    items: await Promise.all(items.map(async (item: any) => {
      const info = await lookupItemInfo(db, item.item_code)
      return {
        itemName: item.item_name,
        itemNameAr: info.item_name_ar || undefined,
        qty: item.qty,
        rate: item.rate,
        amount: item.amount,
        description: info.description || undefined,
        descriptionAr: info.description_ar || undefined,
        modifiers: item.modifiers ? JSON.parse(item.modifiers) : undefined,
        specialInstructions: item.special_instructions,
        discountPercent: item.discount_percent,
        discountAmount: item.discount_amount
      }
    })),
    subtotal,
    taxTotal: computedTax,
    taxLabel,
    taxRate,
    discountAmount: totalDiscount,
    discountPercent: discPct,
    discountFixed: discAmt,
    grandTotal: computedGrandTotal,
    payments: payments.map((p: any) => ({ method: /^Guest \d/.test(p.reference || '') ? `${p.payment_method} (${p.reference})` : p.payment_method, amount: p.amount })),
    change: payments.some((p: any) => p.payment_method === 'Card') ? 0 : Math.max(0, totalPaid - computedGrandTotal),
    promoName: order.promo_name || undefined,
    orderNotes: order.order_notes || undefined,
    tipAmount: order.tip_amount || 0
  }

  const t0 = Date.now()
  const receipt = generateReceipt(receiptData)
  const printBuffer = await processForPrinter(receipt, printer.paper_width || 80)
  const t1 = Date.now()
  const result = await sendWithCopies(printer, printBuffer, getCopyCount('receipt'))
  console.log(`[Print] receipt ${order.table_name || order.order_number} → ${printer.printer_name} ${Date.now() - t1} ms (render ${t1 - t0} ms)${result.success ? '' : ` FAILED: ${result.error}`}`)
  await logPrint(orderId, 'receipt', printer.id, result.success, result.error)
  return result
}

export async function printPrepDoc(orderId: string): Promise<{ success: boolean; error?: string }> {
  const db = getDb()

  const orderStmt = db.prepare('SELECT * FROM orders WHERE id = ?')
  orderStmt.bind([orderId])
  if (!(await orderStmt.step())) { orderStmt.free(); return { success: false, error: 'Order not found' } }
  const order = orderStmt.getAsObject() as any
  orderStmt.free()

  const items = await getOrderItems(orderId)

  // Find printer: prep_doc route → receipt route → first printer
  const routes = await getPrintRoutes()
  const printers = await getPrinters()

  const prepRoute = routes.find((r) => r.print_type === 'prep_doc')
  const receiptRoute = routes.find((r) => r.print_type === 'receipt')
  const route = prepRoute || receiptRoute
  const printer = route ? printers.find((p) => p.id === route.printer_id) : printers[0]
  if (!printer) return { success: false, error: 'No printer configured for preparation document' }

  const prepData = {
    orderNumber: order.order_number,
    orderType: order.order_type,
    tableName: order.table_name,
    guests: order.guests,
    waiterName: order.waiter_name || undefined,
    cashierName: order.cashier_name || '',
    orderNotes: order.order_notes || undefined,
    items: await Promise.all(items.map(async (item: any) => {
      const info = await lookupItemInfo(db, item.item_code)
      return {
        itemName: item.item_name,
        itemNameAr: info.item_name_ar || undefined,
        qty: item.qty,
        modifiers: item.modifiers ? JSON.parse(item.modifiers) : undefined,
        specialInstructions: item.special_instructions
      }
    }))
  }

  const doc = generatePrepDoc(prepData)
  const printBuffer = await processForPrinter(doc, printer.paper_width || 80)
  const result = await sendWithCopies(printer, printBuffer, getCopyCount('prep_doc'))
  await logPrint(orderId, 'prep_doc', printer.id, result.success, result.error)
  return result
}

export async function printInvoice(orderId: string, cartDiscount?: { percent: number; amount: number; promoName?: string; grandTotal?: number }): Promise<{ success: boolean; error?: string }> {
  const db = getDb()

  const orderStmt = db.prepare('SELECT * FROM orders WHERE id = ?')
  orderStmt.bind([orderId])
  if (!(await orderStmt.step())) { orderStmt.free(); return { success: false, error: 'Order not found' } }
  const order = orderStmt.getAsObject() as any
  orderStmt.free()

  const items = await getOrderItems(orderId)

  // Find printer: invoice route → receipt route → first printer
  const routes = await getPrintRoutes()
  const printers = await getPrinters()

  const invoiceRoute = routes.find((r) => r.print_type === 'invoice')
  const receiptRoute = routes.find((r) => r.print_type === 'receipt')
  const route = invoiceRoute || receiptRoute
  const printer = route ? printers.find((p) => p.id === route.printer_id) : printers[0]
  if (!printer) return { success: false, error: 'No printer configured for invoice' }

  const config = getAllReceiptConfig()
  const taxEnabled = config.tax_enabled === '1'
  const taxRate = taxEnabled ? parseFloat(config.tax_rate || '0') : 0
  const taxLabel = config.tax_label || 'VAT'

  // Use cart discount if provided (invoice printed before payment saves to DB)
  const itemsSubtotal = items.reduce((sum: number, item: any) => sum + item.amount, 0)
  const subtotal = itemsSubtotal || order.subtotal || 0
  const discPct = cartDiscount?.percent ?? order.discount_percent ?? 0
  const discAmt = cartDiscount?.amount ?? order.discount_amount ?? 0
  const totalDiscount = subtotal * (discPct / 100) + discAmt
  const afterDiscount = Math.max(0, subtotal - totalDiscount)
  const taxTotal = afterDiscount * (taxRate / 100)
  const promoName = cartDiscount?.promoName ?? order.promo_name

  const invoiceData = {
    orderNumber: order.order_number,
    orderType: order.order_type,
    tableName: order.table_name,
    guests: order.guests,
    cashierName: order.cashier_name || '',
    waiterName: order.waiter_name || undefined,
    items: await Promise.all(items.map(async (item: any) => {
      const info = await lookupItemInfo(db, item.item_code)
      return {
        itemName: item.item_name,
        itemNameAr: info.item_name_ar || undefined,
        qty: item.qty,
        rate: item.rate,
        amount: item.amount,
        description: info.description || undefined,
        descriptionAr: info.description_ar || undefined,
        modifiers: item.modifiers ? JSON.parse(item.modifiers) : undefined,
        specialInstructions: item.special_instructions,
        discountPercent: item.discount_percent,
        discountAmount: item.discount_amount
      }
    })),
    subtotal,
    taxTotal,
    taxLabel,
    taxRate,
    discountAmount: totalDiscount,
    discountPercent: discPct,
    discountFixed: discAmt,
    grandTotal: cartDiscount?.grandTotal ?? order.grand_total ?? Math.max(0, afterDiscount + taxTotal),
    payments: [],
    change: 0,
    promoName: promoName || undefined,
    orderNotes: order.order_notes || undefined
  }

  const invoice = generateInvoice(invoiceData)
  const printBuffer = await processForPrinter(invoice, printer.paper_width || 80)
  const result = await sendWithCopies(printer, printBuffer, getCopyCount('invoice'))
  await logPrint(orderId, 'invoice', printer.id, result.success, result.error)
  return result
}

// One KOT run at a time per order: the till no longer waits for the printer, so a second Send can
// arrive while the first is printing; it must see the first run's lines as printed, not print them again.
const kotQueue = new Map<string, Promise<unknown>>()
export function printKots(orderId: string, source: 'auto' | 'manual' | 'reprint' = 'manual', actorName?: string): Promise<{ success: boolean; printed: number; errors: string[] }> {
  const prev = kotQueue.get(orderId) || Promise.resolve()
  const run = prev.catch(() => {}).then(() => printKotsNow(orderId, source, actorName))
  kotQueue.set(orderId, run)
  run.finally(() => { if (kotQueue.get(orderId) === run) kotQueue.delete(orderId) }).catch(() => {})
  return run
}

async function printKotsNow(orderId: string, source: 'auto' | 'manual' | 'reprint' = 'manual', actorName?: string): Promise<{ success: boolean; printed: number; errors: string[] }> {
  const db = getDb()
  const errors: string[] = []
  let printed = 0

  // Get order
  const orderStmt = db.prepare('SELECT * FROM orders WHERE id = ?')
  orderStmt.bind([orderId])
  if (!(await orderStmt.step())) { orderStmt.free(); return { success: false, printed: 0, errors: ['Order not found'] } }
  const order = orderStmt.getAsObject() as any
  orderStmt.free()

  const allItems = await getOrderItems(orderId)
  // For reprint: print all items. Otherwise: only items not yet printed on KOT.
  const items = source === 'reprint' ? allItems : allItems.filter((i: any) => !i.kot_printed)
  if (items.length === 0) return { success: true, printed: 0, errors: [] }
  const routes = await getPrintRoutes()
  const printers = await getPrinters()

  // Group items by their print route (item_group → printer)
  const kotRoutes = routes.filter((r) => r.print_type === 'kot')
  if (kotRoutes.length === 0) return { success: false, printed: 0, errors: ['No KOT printers configured'] }

  // Routes with a specific item_group filter
  const specificRoutes = kotRoutes.filter((r) => r.item_group)
  // Catch-all route: one without item_group, or fallback to first route
  const catchAllRoute = kotRoutes.find((r) => !r.item_group && !r.kitchen_station) || kotRoutes[0]

  // Build printer -> items mapping (group by printer — one KOT per printer)
  const routeItems: Record<string, { printer: PrinterConfig; station: string; items: any[] }> = {}

  for (const item of items) {
    const itemInfo = await lookupItemInfo(db, item.item_code)
    const itemGroup = itemInfo.item_group || ''
    const kitchenStation = itemInfo.kitchen_station || ''

    // Find matching specific route for this item's group
    let route = specificRoutes.find((r) => r.item_group === itemGroup)
    if (!route) {
      // Try kitchen_station
      route = kotRoutes.find((r) => r.kitchen_station && r.kitchen_station === kitchenStation)
    }
    if (!route) {
      // No specific match — use catch-all route
      route = catchAllRoute
    }

    const printer = printers.find((p) => p.id === route!.printer_id)
    if (!printer) continue

    // Group by printer ID — all items for the same printer get one KOT
    const routeKey = printer.id
    if (!routeItems[routeKey]) {
      routeItems[routeKey] = {
        printer,
        station: printer.printer_name,
        items: []
      }
    }
    routeItems[routeKey].items.push(item)
  }

  // Alias for the loop below
  const printerItems = routeItems

  // Build every KOT first (numbers stay in order), then send to the printers in parallel: the bar
  // and the kitchen no longer wait for each other. Copies go as one job per printer.
  const tStart = Date.now()
  const label = order.table_name || order.order_number
  const groups = Object.values(printerItems)
  const jobs: { group: typeof groups[number]; buffer: Buffer; renderMs: number }[] = []
  for (const group of groups) {
    const kotNumber = await getNextKotNumber()
    const kotData = {
      kotNumber,
      stationName: group.station,
      orderNumber: order.order_number,
      orderType: order.order_type,
      tableName: order.table_name,
      cashierName: order.cashier_name || '',
      waiterName: order.waiter_name || undefined,
      orderNotes: order.order_notes || undefined,
      items: await Promise.all(group.items.map(async (item: any) => {
        const info = await lookupItemInfo(db, item.item_code)
        return {
          itemName: item.item_name,
          itemNameAr: info.item_name_ar || undefined,
          qty: item.qty,
          modifiers: item.modifiers ? JSON.parse(item.modifiers) : undefined,
          specialInstructions: item.special_instructions
        }
      }))
    }
    const t0 = Date.now()
    const buffer = await processForPrinter(generateKot(kotData), group.printer.paper_width || 80)
    jobs.push({ group, buffer, renderMs: Date.now() - t0 })
  }

  const results = await Promise.all(jobs.map(async (job) => {
    const t0 = Date.now()
    const result = await sendWithCopies(job.group.printer, job.buffer, getCopyCount('kot'))
    console.log(`[Print] kot ${label} → ${job.group.printer.printer_name} ${Date.now() - t0} ms (render ${job.renderMs} ms)${result.success ? '' : ` FAILED: ${result.error}`}`)
    return { job, result }
  }))

  const sentItemIds: string[] = []
  for (const { job, result } of results) {
    await logPrint(orderId, 'kot', job.group.printer.id, result.success, result.error, source, actorName)
    if (result.success) {
      printed++
      sentItemIds.push(...job.group.items.map((i: any) => i.id))
    } else {
      errors.push(`${job.group.printer.printer_name}: ${result.error}`)
    }
  }
  console.log(`[Print] kot ${label} total ${Date.now() - tStart} ms, ${printed}/${jobs.length} printers`)

  // Mark as sent only what a printer accepted, so Retry prints exactly what the kitchen is missing
  if (printed > 0) await db.run('UPDATE orders SET kot_printed = 1 WHERE id = ?', [orderId])
  if (source !== 'reprint') {
    for (const id of sentItemIds) {
      await db.run("UPDATE order_items SET kot_printed = 1, sent_at = COALESCE(sent_at, datetime('now')) WHERE id = ?", [id])
    }
  }
  await saveDatabase()

  // Auto-print Prep Doc alongside KOT if enabled
  const prepDocConfig = getAllReceiptConfig()
  if (prepDocConfig.prep_doc_enabled !== '0' && prepDocConfig.prep_doc_auto_print !== '0') {
    try {
      await printPrepDoc(orderId)
    } catch (err: any) {
      errors.push(`Prep Doc: ${err.message}`)
    }
  }

  return { success: errors.length === 0, printed, errors }
}

export async function printAmendmentKot(orderId: string, amendments: { action: string; itemName: string; detail?: string }[]): Promise<{ success: boolean; error?: string }> {
  const db = getDb()

  const orderStmt = db.prepare('SELECT * FROM orders WHERE id = ?')
  orderStmt.bind([orderId])
  if (!(await orderStmt.step())) { orderStmt.free(); return { success: false, error: 'Order not found' } }
  const order = orderStmt.getAsObject() as any
  orderStmt.free()

  const routes = await getPrintRoutes()
  const printers = await getPrinters()
  const kotRoute = routes.find((r) => r.print_type === 'kot')
  if (!kotRoute) return { success: false, error: 'No KOT printer configured' }

  const printer = printers.find((p) => p.id === kotRoute.printer_id)
  if (!printer) return { success: false, error: 'KOT printer not found' }

  const kotNumber = await getNextKotNumber()
  const kot = generateKot({
    kotNumber,
    stationName: 'KITCHEN',
    orderNumber: order.order_number,
    orderType: order.order_type,
    tableName: order.table_name,
    cashierName: order.cashier_name || '',
    items: [],
    isAmendment: true,
    amendmentActions: amendments
  })

  const kotBuffer = await processForPrinter(kot, printer.paper_width || 80)
  const result = await sendToPrinter(printer, kotBuffer)
  await logPrint(orderId, 'kot_amendment', printer.id, result.success, result.error)
  return result
}

export async function printWaiterCopy(orderId: string, cartDiscount?: { percent: number; amount: number; promoName?: string }): Promise<{ success: boolean; error?: string }> {
  const db = getDb()

  const orderStmt = db.prepare('SELECT * FROM orders WHERE id = ?')
  orderStmt.bind([orderId])
  if (!(await orderStmt.step())) { orderStmt.free(); return { success: false, error: 'Order not found' } }
  const order = orderStmt.getAsObject() as any
  orderStmt.free()

  const items = await getOrderItems(orderId)

  // Print to receipt printer
  const routes = await getPrintRoutes()
  const receiptRoute = routes.find((r) => r.print_type === 'receipt')
  if (!receiptRoute) return { success: false, error: 'No receipt printer configured' }

  const printers = await getPrinters()
  const printer = printers.find((p) => p.id === receiptRoute.printer_id)
  if (!printer) return { success: false, error: 'Receipt printer not found' }

  const itemsSubtotal = items.reduce((s: number, i: any) => s + i.amount, 0)
  const subtotal = itemsSubtotal || order.subtotal || 0
  const discPct = cartDiscount?.percent ?? order.discount_percent ?? 0
  const discAmt = cartDiscount?.amount ?? order.discount_amount ?? 0
  const totalDiscount = subtotal * (discPct / 100) + discAmt
  const afterDiscount = Math.max(0, subtotal - totalDiscount)
  const waiterTaxCfg = getAllReceiptConfig()
  const waiterTaxRate = waiterTaxCfg.tax_enabled === '1' ? parseFloat(waiterTaxCfg.tax_rate || '0') : 0
  const waiterTax = afterDiscount * (waiterTaxRate / 100)

  const waiterData = {
    orderNumber: order.order_number,
    orderType: order.order_type,
    tableName: order.table_name,
    guests: order.guests,
    cashierName: order.cashier_name || '',
    orderNotes: order.order_notes || undefined,
    items: await Promise.all(items.map(async (item: any) => {
      const info = await lookupItemInfo(db, item.item_code)
      return {
        itemName: item.item_name,
        itemNameAr: info.item_name_ar || undefined,
        qty: item.qty,
        rate: item.rate,
        amount: item.amount,
        modifiers: item.modifiers ? JSON.parse(item.modifiers) : undefined,
        specialInstructions: item.special_instructions,
        discountPercent: item.discount_percent,
        discountAmount: item.discount_amount
      }
    })),
    subtotal,
    discountAmount: totalDiscount,
    discountPercent: discPct,
    discountFixed: discAmt,
    promoName: cartDiscount?.promoName ?? order.promo_name ?? undefined,
    // the waiter collects the bill: its total includes tax, like the receipt
    taxTotal: waiterTax,
    taxLabel: waiterTaxCfg.tax_label || 'VAT',
    taxRate: waiterTaxRate,
    grandTotal: Math.max(0, afterDiscount + waiterTax)
  }

  const copy = generateWaiterCopy(waiterData)
  const copyBuffer = await processForPrinter(copy, printer.paper_width || 80)
  const result = await sendToPrinter(printer, copyBuffer)
  await logPrint(orderId, 'waiter_copy', printer.id, result.success, result.error)
  return result
}

export async function printVoidSlip(orderId: string, voidReason: string, voidedBy: string, removedItems?: { itemName: string; qty: number; rate: number; amount: number }[], voidRemarks?: string, voidDisposition?: string): Promise<{ success: boolean; error?: string }> {
  const db = getDb()

  const orderStmt = db.prepare('SELECT * FROM orders WHERE id = ?')
  orderStmt.bind([orderId])
  if (!(await orderStmt.step())) { orderStmt.free(); return { success: false, error: 'Order not found' } }
  const order = orderStmt.getAsObject() as any
  orderStmt.free()

  // Use receipt printer
  const routes = await getPrintRoutes()
  const receiptRoute = routes.find((r) => r.print_type === 'receipt')
  if (!receiptRoute) return { success: false, error: 'No receipt printer configured' }

  const printers = await getPrinters()
  const printer = printers.find((p) => p.id === receiptRoute.printer_id)
  if (!printer) return { success: false, error: 'Receipt printer not found' }

  // Use provided removedItems (for single item removal) or fetch all from DB including voided (for full void)
  const slipItems = removedItems || (await getOrderItems(orderId, true)).map((item: any) => ({
    itemName: item.item_name,
    qty: item.qty,
    rate: item.rate,
    amount: item.amount
  }))

  const voidData = {
    orderNumber: order.order_number,
    orderType: order.order_type,
    tableName: order.table_name,
    cashierName: order.cashier_name || '',
    voidReason,
    voidedBy,
    voidRemarks: voidRemarks || '',
    voidDisposition: voidDisposition || '',
    items: slipItems,
    grandTotal: slipItems.reduce((s: number, i: any) => s + i.amount, 0)
  }

  const slip = generateVoidSlip(voidData)
  const printBuffer = await processForPrinter(slip, printer.paper_width || 80)
  const result = await sendToPrinter(printer, printBuffer)
  await logPrint(orderId, 'void_slip', printer.id, result.success, result.error)
  return result
}

/** Split bill: one guest's share slip on the receipt printer (nothing is stored). */
export async function printGuestShare(data: GuestShareData): Promise<{ success: boolean; error?: string }> {
  const routes = await getPrintRoutes()
  const receiptRoute = routes.find((r) => r.print_type === 'receipt')
  if (!receiptRoute) return { success: false, error: 'No receipt printer configured' }
  const printers = await getPrinters()
  const printer = printers.find((p) => p.id === receiptRoute.printer_id)
  if (!printer) return { success: false, error: 'Receipt printer not found' }
  const buffer = await processForPrinter(generateGuestShare(data), printer.paper_width || 80)
  return await sendToPrinter(printer, buffer)
}

export async function printCloseShift(sessionId: string): Promise<{ success: boolean; error?: string }> {
  const db = getDb()

  const sessStmt = db.prepare('SELECT * FROM sessions WHERE id = ?')
  sessStmt.bind([sessionId])
  if (!(await sessStmt.step())) { sessStmt.free(); return { success: false, error: 'Session not found' } }
  const session = sessStmt.getAsObject() as any
  sessStmt.free()

  const routes = await getPrintRoutes()
  const receiptRoute = routes.find((r) => r.print_type === 'receipt')
  if (!receiptRoute) return { success: false, error: 'No receipt printer' }
  const printers = await getPrinters()
  const printer = printers.find((p) => p.id === receiptRoute.printer_id)
  if (!printer) return { success: false, error: 'Printer not found' }

  const voidedOrders = await getSessionVoidedOrders(sessionId)
  const voidedItems = await getSessionVoidedItems(sessionId)

  const slip = generateCloseShiftSlip({
    userName: session.user_name || '',
    openedAt: session.opened_at || '',
    closedAt: session.closed_at || '',
    totalSales: session.total_sales || 0,
    totalOrders: session.total_orders || 0,
    openingCash: session.opening_cash || 0,
    closingCash: session.closing_cash || 0,
    paymentBreakdown: session.payment_breakdown ? JSON.parse(session.payment_breakdown) : {},
    expectedBalance: session.expected_balance ? JSON.parse(session.expected_balance) : [],
    closingBalance: session.closing_balance ? JSON.parse(session.closing_balance) : [],
    remarks: session.remarks || '',
    voidedOrders,
    voidedItems
  })

  const printBuffer = await processForPrinter(slip, printer.paper_width || 80)
  const result = await sendToPrinter(printer, printBuffer)
  return result
}
