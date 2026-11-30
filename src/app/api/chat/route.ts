import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { runCopilotQuery } from "@/lib/retrieval";

const ChatRequestSchema = z.object({
  query: z.string().min(2).max(1000),
  filters: z
    .object({
      lineIds: z.array(z.string()).optional(),
      boroughs: z.array(z.string()).optional(),
      docType: z.enum(["sop", "incident", "station_profile", "gtfs_stop", ""]).optional(),
    })
    .optional(),
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const parsed = ChatRequestSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request payload", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const result = await runCopilotQuery(parsed.data.query, parsed.data.filters ?? {});
    return NextResponse.json(result);
  } catch (err) {
    console.error("/api/chat error:", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to process operational query.",
      },
      { status: 500 }
    );
  }
}
