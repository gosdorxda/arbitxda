import { NextResponse } from "next/server";
import { getPoolSummary } from "@/lib/pool-summary";
import { isValidDexAddress } from "@/lib/dex-pools-types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/pool-summary?chain=ERC20|BEP20|SOL&contract=...&symbol=... — read-only, dari DB kita. */
export function GET(request: Request) {
  const url = new URL(request.url);
  const chain = (url.searchParams.get("chain") ?? "").trim().toUpperCase();
  const contract = (url.searchParams.get("contract") ?? "").trim();
  const symbol = url.searchParams.get("symbol");
  if (!chain || !isValidDexAddress(chain, contract)) {
    return NextResponse.json({ ok: false, error: "chain/contract tidak valid" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  try {
    const summary = getPoolSummary(chain, contract, symbol);
    return NextResponse.json({ ok: true, summary }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ ok: false, error: message.slice(0, 200) }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
