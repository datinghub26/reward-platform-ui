"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { supabaseAdmin } from "@/lib/supabase/admin";

async function verifyAdmin() {
  const supabase = await createClient();
  const [userRes, sessionRes] = await Promise.all([
    supabase.auth.getUser(),
    supabase.auth.getSession(),
  ]);

  const user = userRes.data?.user || sessionRes.data?.session?.user;

  if (!user) {
    return { authorized: false, error: "Authentication required." };
  }

  const { data: isAdmin } = await supabase.rpc("is_admin");
  if (isAdmin === true) {
    return { authorized: true, adminUser: user };
  }

  const { data: adminRecord } = await supabaseAdmin
    .from("admin_users")
    .select("user_id")
    .eq("user_id", user.id)
    .maybeSingle();

  if (adminRecord) {
    return { authorized: true, adminUser: user };
  }

  return { authorized: false, error: "Administrator access required." };
}

export async function getLeadDetailsAction(conversionId: string) {
  const auth = await verifyAdmin();
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  try {
    const { data: conv, error: convErr } = await supabaseAdmin
      .from("conversions")
      .select("*, offers(title, category, reward_points, reward_usd)")
      .eq("id", conversionId)
      .single();

    if (convErr || !conv) {
      return { success: false, error: "Conversion record not found." };
    }

    let clickData = null;
    if (conv.click_id) {
      const { data: click } = await supabaseAdmin
        .from("offer_clicks")
        .select("*")
        .eq("click_id", conv.click_id)
        .maybeSingle();
      clickData = click;
    }

    const [profileRes, authUserRes] = await Promise.all([
      supabaseAdmin
        .from("user_profiles")
        .select("id, display_name, available_points, lifetime_points, country_code, status")
        .eq("id", conv.user_id)
        .maybeSingle(),
      supabaseAdmin.auth.admin.getUserById(conv.user_id),
    ]);

    const profile = profileRes.data;
    const authUser = authUserRes.data?.user;

    return {
      success: true,
      data: {
        conversion: conv,
        click: clickData,
        user: {
          id: conv.user_id,
          email: authUser?.email || "Unknown",
          display_name: profile?.display_name || authUser?.email?.split("@")[0] || "User",
          available_points: Number(profile?.available_points ?? 0),
          lifetime_points: Number(profile?.lifetime_points ?? 0),
          country_code: profile?.country_code || clickData?.country_code || "BD",
          status: profile?.status || "active",
        },
      },
    };
  } catch (err: unknown) {
    console.error("getLeadDetailsAction error:", err);
    return { success: false, error: (err as Error).message || "Failed to load lead details." };
  }
}

async function reverseSingleLead(conversionId: string, reason?: string) {
  // 1. Fetch conversion
  const { data: conv, error: convErr } = await supabaseAdmin
    .from("conversions")
    .select("*")
    .eq("id", conversionId)
    .single();

  if (convErr || !conv) {
    return { success: false, error: "Conversion record not found." };
  }

  if (conv.status === "reversed") {
    return { success: false, error: "This conversion is already reversed." };
  }

  const rewardPoints = Number(conv.reward_points ?? 0);
  const userId = conv.user_id;

  // 2. Try process_offer_postback RPC if click_id and provider_conversion_id exist
  let rpcSuccess = false;
  if (conv.click_id && conv.provider_conversion_id) {
    try {
      const { data: revRpc, error: rpcErr } = await supabaseAdmin.rpc("process_offer_postback", {
        p_click_id: conv.click_id,
        p_status: "reversed",
        p_provider_name: conv.provider_name || "RewardNova Admin",
        p_provider_conversion_id: conv.provider_conversion_id,
        p_payout_usd: Number(conv.payout_usd ?? 0),
        p_payload: { reason: reason?.trim() || "Manual Admin Reversal" },
      });

      if (!rpcErr && revRpc?.ok) {
        rpcSuccess = true;
      }
    } catch (rpcEx) {
      console.warn("RPC reversal fallback triggered:", rpcEx);
    }
  }

  // 3. Fallback direct atomic reversal if RPC did not handle
  if (!rpcSuccess) {
    const { data: profile } = await supabaseAdmin
      .from("user_profiles")
      .select("available_points")
      .eq("id", userId)
      .single();

    const currentBal = Number(profile?.available_points ?? 0);
    const newBal = Math.max(0, currentBal - rewardPoints);

    await supabaseAdmin
      .from("user_profiles")
      .update({
        available_points: newBal,
        updated_at: new Date().toISOString(),
      })
      .eq("id", userId);

    await supabaseAdmin.from("reward_ledger").insert({
      user_id: userId,
      conversion_id: conversionId,
      entry_type: "reversal",
      points: -Math.abs(rewardPoints),
      balance_after: newBal,
      description: `Admin reversal: ${reason?.trim() || "Manual lead reversal"}`,
      created_at: new Date().toISOString(),
    });

    await supabaseAdmin
      .from("conversions")
      .update({
        status: "reversed",
        updated_at: new Date().toISOString(),
      })
      .eq("id", conversionId);
  }

  // 4. Deliver in-app notification to member
  if (rewardPoints > 0) {
    await supabaseAdmin.from("notifications").insert({
      user_id: userId,
      type: "system",
      title: "Lead Reversed ⚠️",
      message: `Your reward of ${rewardPoints.toLocaleString()} points was reversed by admin: "${reason?.trim() || "Manual lead reversal"}"`,
      is_read: false,
    });
  }

  return { success: true };
}

export async function reverseLeadAction(params: {
  conversionId: string;
  reason?: string;
}) {
  const auth = await verifyAdmin();
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  const { conversionId, reason } = params;

  try {
    const res = await reverseSingleLead(conversionId, reason);
    if (!res.success) return res;

    revalidatePath("/admin/leads");
    revalidatePath("/admin");
    return { success: true };
  } catch (err: unknown) {
    console.error("reverseLeadAction error:", err);
    return { success: false, error: (err as Error).message || "Failed to reverse lead." };
  }
}

async function approveSingleLead(conversionId: string) {
  const { data: conv, error: convErr } = await supabaseAdmin
    .from("conversions")
    .select("*, offers(title, reward_points)")
    .eq("id", conversionId)
    .single();

  if (convErr || !conv) {
    return { success: false, error: "Conversion record not found." };
  }

  if (conv.status !== "pending") {
    return { success: false, error: `Only pending leads can be approved (current status: ${conv.status}).` };
  }

  const rewardPoints =
    Number(conv.reward_points ?? 0) ||
    Number((conv.offers as any)?.reward_points ?? 0) ||
    Math.max(100, Math.round(Number(conv.payout_usd ?? 0) * 1000));
  const userId = conv.user_id;
  const offerTitle = (conv.offers as any)?.title || conv.provider_name || "Offer";

  const { data: profile } = await supabaseAdmin
    .from("user_profiles")
    .select("available_points, pending_points, lifetime_points, leaderboard_points")
    .eq("id", userId)
    .maybeSingle();

  const currentAvailable = Number(profile?.available_points ?? 0);
  const currentPending = Number(profile?.pending_points ?? 0);
  const currentLifetime = Number(profile?.lifetime_points ?? 0);
  const currentLeaderboard = Number(profile?.leaderboard_points ?? 0);

  const newAvailable = currentAvailable + rewardPoints;
  const newPending = Math.max(0, currentPending - rewardPoints);
  const newLifetime = currentLifetime + rewardPoints;
  const newLeaderboard = currentLeaderboard + rewardPoints;

  await Promise.all([
    supabaseAdmin
      .from("user_profiles")
      .update({
        available_points: newAvailable,
        pending_points: newPending,
        lifetime_points: newLifetime,
        leaderboard_points: newLeaderboard,
        updated_at: new Date().toISOString(),
      })
      .eq("id", userId),
    supabaseAdmin
      .from("conversions")
      .update({
        status: "approved",
        reward_points: rewardPoints,
        updated_at: new Date().toISOString(),
      })
      .eq("id", conversionId),
    supabaseAdmin.from("reward_ledger").insert({
      user_id: userId,
      conversion_id: conversionId,
      entry_type: "credit",
      points: rewardPoints,
      balance_after: newAvailable,
      description: `Reward for approved lead: ${offerTitle}`,
      created_at: new Date().toISOString(),
    }),
    supabaseAdmin.from("activity_log").insert({
      user_id: userId,
      event_type: "reward_credited",
      title: "Reward credited",
      description: offerTitle,
      points_delta: rewardPoints,
      created_at: new Date().toISOString(),
    }),
    supabaseAdmin.from("notifications").insert({
      user_id: userId,
      type: "reward",
      title: "Reward Approved! 🎁",
      message: `Your pending reward of ${rewardPoints.toLocaleString()} points for "${offerTitle}" has been verified and credited to your balance!`,
      is_read: false,
      created_at: new Date().toISOString(),
    }),
    conv.click_id
      ? supabaseAdmin
          .from("offer_clicks")
          .update({
            status: "converted",
            converted_at: new Date().toISOString(),
          })
          .eq("click_id", conv.click_id)
      : Promise.resolve(),
  ]);

  // Referral and level bonuses
  try {
    const { processReferralCommission } = await import("@/lib/referrals");
    await processReferralCommission(userId, rewardPoints);
  } catch (e) {
    console.error("Referral commission error on approveLeadAction:", e);
  }

  try {
    const { processLevelMultiplierBonus } = await import("@/lib/levels");
    await processLevelMultiplierBonus(userId, rewardPoints);
  } catch (e) {
    console.error("Level multiplier error on approveLeadAction:", e);
  }

  return { success: true, points: rewardPoints };
}

export async function approveLeadAction(conversionId: string) {
  const auth = await verifyAdmin();
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  try {
    const res = await approveSingleLead(conversionId);
    if (!res.success) return res;

    revalidatePath("/admin/leads");
    revalidatePath("/admin");
    revalidatePath("/dashboard");
    revalidatePath("/transactions");
    return { success: true, points: res.points };
  } catch (err: unknown) {
    console.error("approveLeadAction error:", err);
    return { success: false, error: (err as Error).message || "Failed to approve lead." };
  }
}

async function rejectSingleLead(conversionId: string, reason?: string) {
  const { data: conv, error: convErr } = await supabaseAdmin
    .from("conversions")
    .select("*, offers(title)")
    .eq("id", conversionId)
    .single();

  if (convErr || !conv) {
    return { success: false, error: "Conversion record not found." };
  }

  if (conv.status !== "pending") {
    return { success: false, error: `Only pending leads can be rejected (current status: ${conv.status}).` };
  }

  const rewardPoints = Number(conv.reward_points ?? 0);
  const userId = conv.user_id;

  const { data: profile } = await supabaseAdmin
    .from("user_profiles")
    .select("pending_points")
    .eq("id", userId)
    .maybeSingle();

  const currentPending = Number(profile?.pending_points ?? 0);
  const newPending = Math.max(0, currentPending - rewardPoints);

  await Promise.all([
    supabaseAdmin
      .from("user_profiles")
      .update({
        pending_points: newPending,
        updated_at: new Date().toISOString(),
      })
      .eq("id", userId),
    supabaseAdmin
      .from("conversions")
      .update({
        status: "rejected",
        updated_at: new Date().toISOString(),
      })
      .eq("id", conversionId),
    supabaseAdmin.from("notifications").insert({
      user_id: userId,
      type: "system",
      title: "Lead Rejected ⚠️",
      message: `Your pending lead for "${(conv.offers as any)?.title || "Offer"}" was rejected${reason ? `: ${reason}` : "."}`,
      is_read: false,
      created_at: new Date().toISOString(),
    }),
    conv.click_id
      ? supabaseAdmin
          .from("offer_clicks")
          .update({ status: "rejected" })
          .eq("click_id", conv.click_id)
      : Promise.resolve(),
  ]);

  return { success: true };
}

export async function rejectLeadAction(params: {
  conversionId: string;
  reason?: string;
}) {
  const auth = await verifyAdmin();
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  const { conversionId, reason } = params;

  try {
    const res = await rejectSingleLead(conversionId, reason);
    if (!res.success) return res;

    revalidatePath("/admin/leads");
    revalidatePath("/admin");
    revalidatePath("/dashboard");
    revalidatePath("/transactions");
    return { success: true };
  } catch (err: unknown) {
    console.error("rejectLeadAction error:", err);
    return { success: false, error: (err as Error).message || "Failed to reject lead." };
  }
}

export async function deleteLeadAction(conversionId: string) {
  const auth = await verifyAdmin();
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  try {
    // Unlink conversion_id from reward_ledger to satisfy foreign key constraints
    // while maintaining permanent financial audit logs
    await supabaseAdmin
      .from("reward_ledger")
      .update({ conversion_id: null })
      .eq("conversion_id", conversionId);

    const { error } = await supabaseAdmin
      .from("conversions")
      .delete()
      .eq("id", conversionId);

    if (error) {
      return { success: false, error: error.message };
    }

    revalidatePath("/admin/leads");
    revalidatePath("/admin");
    return { success: true };
  } catch (err: unknown) {
    console.error("deleteLeadAction error:", err);
    return { success: false, error: (err as Error).message || "Failed to delete lead." };
  }
}

export async function bulkDeleteLeadsAction(conversionIds: string[]) {
  const auth = await verifyAdmin();
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  if (!conversionIds || conversionIds.length === 0) {
    return { success: false, error: "No leads selected for deletion." };
  }

  try {
    const CHUNK_SIZE = 25;
    for (let i = 0; i < conversionIds.length; i += CHUNK_SIZE) {
      const chunk = conversionIds.slice(i, i + CHUNK_SIZE);

      // Unlink conversion_ids from reward_ledger to satisfy foreign key constraints
      await supabaseAdmin
        .from("reward_ledger")
        .update({ conversion_id: null })
        .in("conversion_id", chunk);

      const { error } = await supabaseAdmin
        .from("conversions")
        .delete()
        .in("id", chunk);

      if (error) {
        return { success: false, error: error.message };
      }
    }

    revalidatePath("/admin/leads");
    revalidatePath("/admin");
    return { success: true, count: conversionIds.length };
  } catch (err: unknown) {
    console.error("bulkDeleteLeadsAction error:", err);
    return { success: false, error: (err as Error).message || "Failed to bulk delete leads." };
  }
}

export async function bulkApproveLeadsAction(conversionIds: string[]) {
  const auth = await verifyAdmin();
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  if (!conversionIds || conversionIds.length === 0) {
    return { success: false, error: "No leads selected for approval." };
  }

  try {
    const approvedIds: string[] = [];
    let skippedCount = 0;

    for (const id of conversionIds) {
      const res = await approveSingleLead(id);
      if (res.success) {
        approvedIds.push(id);
      } else {
        skippedCount += 1;
      }
    }

    if (approvedIds.length === 0) {
      return { success: false, error: "None of the selected leads were pending approval." };
    }

    revalidatePath("/admin/leads");
    revalidatePath("/admin");
    revalidatePath("/dashboard");
    revalidatePath("/transactions");
    return { success: true, approvedIds, count: approvedIds.length, skippedCount };
  } catch (err: unknown) {
    console.error("bulkApproveLeadsAction error:", err);
    return { success: false, error: (err as Error).message || "Failed to bulk approve leads." };
  }
}

export async function bulkRejectLeadsAction(params: {
  conversionIds: string[];
  reason?: string;
}) {
  const auth = await verifyAdmin();
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  const { conversionIds, reason } = params;
  if (!conversionIds || conversionIds.length === 0) {
    return { success: false, error: "No leads selected for rejection." };
  }

  try {
    const rejectedIds: string[] = [];
    let skippedCount = 0;

    for (const id of conversionIds) {
      const res = await rejectSingleLead(id, reason);
      if (res.success) {
        rejectedIds.push(id);
      } else {
        skippedCount += 1;
      }
    }

    if (rejectedIds.length === 0) {
      return { success: false, error: "None of the selected leads were pending rejection." };
    }

    revalidatePath("/admin/leads");
    revalidatePath("/admin");
    revalidatePath("/dashboard");
    revalidatePath("/transactions");
    return { success: true, rejectedIds, count: rejectedIds.length, skippedCount };
  } catch (err: unknown) {
    console.error("bulkRejectLeadsAction error:", err);
    return { success: false, error: (err as Error).message || "Failed to bulk reject leads." };
  }
}

export async function bulkReverseLeadsAction(params: {
  conversionIds: string[];
  reason?: string;
}) {
  const auth = await verifyAdmin();
  if (!auth.authorized) {
    return { success: false, error: auth.error };
  }

  const { conversionIds, reason } = params;
  if (!conversionIds || conversionIds.length === 0) {
    return { success: false, error: "No leads selected for reversal." };
  }

  try {
    const reversedIds: string[] = [];
    let skippedCount = 0;

    for (const id of conversionIds) {
      const res = await reverseSingleLead(id, reason);
      if (res.success) {
        reversedIds.push(id);
      } else {
        skippedCount += 1;
      }
    }

    if (reversedIds.length === 0) {
      return { success: false, error: "None of the selected leads could be reversed." };
    }

    revalidatePath("/admin/leads");
    revalidatePath("/admin");
    revalidatePath("/dashboard");
    revalidatePath("/transactions");
    return { success: true, reversedIds, count: reversedIds.length, skippedCount };
  } catch (err: unknown) {
    console.error("bulkReverseLeadsAction error:", err);
    return { success: false, error: (err as Error).message || "Failed to bulk reverse leads." };
  }
}
