import express from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
import { upload, cloudinary } from "../middleware/cloudinary.js";

const router = express.Router();
const prisma = new PrismaClient();

// 🛡️ Reusable Authentication Middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      error: "Authorization token missing",
    });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded; // Attach the payload (e.g., { id: "..." }) to the request
    next();
  } catch (err) {
    console.error("Token authentication middleware error:", err);
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({ success: false, error: "Token expired" });
    }
    return res.status(401).json({ success: false, error: "Invalid token" });
  }
};

// ✅ Login API
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: "Email and password are required"
      });
    }

    // 🔍 Find user by email
    const user = await prisma.user.findUnique({
      where: { email },
      include: { role: true, branch: true },
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        error: "Invalid email or password"
      });
    }

    // 🛑 Block deactivated users from logging in
    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        error: "Your account has been deactivated. Please contact your administrator.",
      });
    }

    // 🔑 Verify password
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        error: "Invalid email or password"
      });
    }

    // 🧾 Create token payload
    const payload = {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role?.name || "USER",

      branchId: user.branchId,
      branchName: user.branch?.name || null,
      branchCode: user.branch?.code || null,
    };

    // 🔐 Generate JWT (Note: Changed your comment to match the actual '1d' expiration)
    const token = jwt.sign(payload, process.env.JWT_SECRET, {
      expiresIn: "1d", // valid for 24 hours
    });

    // remember when this user last signed in (shown on the profile page)
    prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } }).catch(() => {});

    // ✅ Return user info and token (the picture is not part of the token — it is only sent to the app)
    return res.json({
      success: true,
      message: "Login successful",
      token,
      user: { ...payload, avatar: user.avatarUrl || null },
    });
  } catch (err) {
    console.error("Login error:", err);
    return res.status(500).json({
      success: false,
      error: "Server error during login"
    });
  }
});

// ✅ Verify Token API
router.post("/verify", async (req, res) => {
  try {
    const authHeader = req.headers.authorization;

    // 🔴 Token missing
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        error: "Authorization token missing",
      });
    }

    const token = authHeader.split(" ")[1];

    // 🔍 Verify token
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // ✅ Token valid
    return res.json({
      success: true,
      message: "Token is valid",
      token,
      user: decoded,
    });
  } catch (err) {
    console.error("Token verification error:", err);

    // ⏰ Token expired
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        error: "Token expired",
      });
    }

    // ❌ Invalid token
    return res.status(401).json({
      success: false,
      error: "Invalid token",
    });
  }
});

// ✅ Get Profile & Permissions API

router.get("/me", authenticateToken, async (req, res) => {
  try {
    // 🗄️ Fetch the latest user state, role, and permission mappings
    const userProfile = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: {
        branch: true,
        role: {
          include: {
            permissionLinks: {
              include: {
                permission: true,
              },
            },
          },
        },
      },
    });

    // 🛑 Verify user hasn't been removed or deactivated since token issuance
    if (!userProfile || !userProfile.isActive) {
      return res.status(401).json({
        success: false,
        error: "User account is inactive or no longer exists",
      });
    }

    // 🔑 Flatten permission connections into a clean string layout
    const permissions = userProfile.role?.permissionLinks.map(
      (link) => link.permission.name
    ) || [];

    // 🔄 Reissue a fresh token (sliding expiry) — same payload shape as /verify
    const freshToken = jwt.sign(
      {
        id: userProfile.id,
        email: userProfile.email,
        fullName: userProfile.fullName,
        role: userProfile.role?.name || "USER",
        branchId: userProfile.branchId,
        branchName: userProfile.branch?.name || null,
        branchCode: userProfile.branch?.code || null,
      },
      process.env.JWT_SECRET,
      { expiresIn: "1d" } // match /login's expiry exactly
    );

    // ✅ Return clean user state, permissions, and refreshed token
    return res.json({
      success: true,
      message: "Token is valid",
      token: freshToken,
      user: {
        id: userProfile.id,
        fullName: userProfile.fullName,
        email: userProfile.email,
        phone: userProfile.phone,
        avatar: userProfile.avatarUrl || null,
        lastLoginAt: userProfile.lastLoginAt || null,
        isActive: userProfile.isActive,
        role: userProfile.role?.name || null,
        branch: userProfile.branch
          ? {
            id: userProfile.branch.id,
            name: userProfile.branch.name,
            code: userProfile.branch.code,
          }
          : null,
        createdAt: userProfile.createdAt,
      },
      permissions,
    });
  } catch (err) {
    console.error("Fetch profile /me error:", err);
    return res.status(500).json({
      success: false,
      error: "Internal server error while fetching user profile",
    });
  }
});

/* ======================= PROFILE (the signed-in user) ======================= */

// Pulls the Cloudinary public id out of an url we stored, so a replaced / removed picture can be deleted (best effort).
const publicIdOf = (url) => {
  const m = String(url || "").match(/\/upload\/(?:[^/]+\/)*?(?:v\d+\/)?(travel_agency_uploads\/[^.]+)/);
  return m ? m[1] : null;
};
const dropOldAvatar = (url) => {
  const id = publicIdOf(url);
  if (id) cloudinary.uploader.destroy(id).catch(() => {});
};

// multer errors (bad type / too big) come back as a clean 400
const avatarUpload = (req, res, next) =>
  upload.single("avatar")(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, error: err.message || "Could not upload the picture" });
    next();
  });

// PUT /api/auth/profile — update my own name / phone / picture (multipart: fullName, phone, avatar, removeAvatar)
router.put("/profile", authenticateToken, avatarUpload, async (req, res) => {
  try {
    const me = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!me || !me.isActive) return res.status(401).json({ success: false, error: "User inactive or removed" });

    // a profile picture must be an image (the shared upload also accepts PDFs for payment slips)
    if (req.file && req.file.mimetype === "application/pdf") {
      dropOldAvatar(req.file.path);
      return res.status(400).json({ success: false, error: "The profile picture must be an image (jpg, png or webp)" });
    }

    const data = {};
    if (req.body.fullName !== undefined) {
      const name = String(req.body.fullName).trim();
      if (name.length < 2) return res.status(400).json({ success: false, error: "Please enter your full name" });
      data.fullName = name;
    }
    if (req.body.phone !== undefined) data.phone = String(req.body.phone).trim() || null;

    if (req.file?.path) {
      data.avatarUrl = req.file.path; // Cloudinary url (same storage the payments use)
    } else if (String(req.body.removeAvatar) === "true") {
      data.avatarUrl = null;
    }

    const user = await prisma.user.update({ where: { id: me.id }, data });
    if (("avatarUrl" in data) && me.avatarUrl && me.avatarUrl !== data.avatarUrl) dropOldAvatar(me.avatarUrl);

    return res.json({
      success: true,
      message: "Profile updated",
      data: { id: user.id, fullName: user.fullName, phone: user.phone, avatar: user.avatarUrl || null },
    });
  } catch (err) {
    console.error("Update profile error:", err);
    return res.status(500).json({ success: false, error: "Failed to update the profile" });
  }
});

// POST /api/auth/change-password — { currentPassword, newPassword }
router.post("/change-password", authenticateToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, error: "Current and new password are required" });
    }
    if (String(newPassword).length < 8) {
      return res.status(400).json({ success: false, error: "The new password must be at least 8 characters" });
    }
    const me = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!me || !me.isActive) return res.status(401).json({ success: false, error: "User inactive or removed" });

    if (!(await bcrypt.compare(String(currentPassword), me.password))) {
      return res.status(400).json({ success: false, error: "The current password is not correct" });
    }
    if (await bcrypt.compare(String(newPassword), me.password)) {
      return res.status(400).json({ success: false, error: "The new password must be different from the current one" });
    }

    await prisma.user.update({ where: { id: me.id }, data: { password: await bcrypt.hash(String(newPassword), 10) } });
    return res.json({ success: true, message: "Password changed" });
  } catch (err) {
    console.error("Change password error:", err);
    return res.status(500).json({ success: false, error: "Failed to change the password" });
  }
});

// GET /api/auth/profile-stats — what this user has done: invoices, sales total, refunds, payments + recent invoices
router.get("/profile-stats", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.id;
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const [invoiceAll, invoiceMonth, refunds, payments, recent] = await Promise.all([
      prisma.salesInvoice.aggregate({ where: { userId }, _count: { _all: true }, _sum: { totalSell: true, totalProfit: true } }),
      prisma.salesInvoice.aggregate({ where: { userId, saleDate: { gte: monthStart } }, _count: { _all: true }, _sum: { totalSell: true } }),
      prisma.refund.count({ where: { processedById: userId } }),
      prisma.vendorCustomerPayment.count({ where: { createdById: userId } }),
      prisma.salesInvoice.findMany({
        where: { userId },
        orderBy: { saleDate: "desc" },
        take: 8,
        select: { id: true, invoiceNo: true, saleDate: true, totalSell: true, branch: { select: { name: true, code: true } }, _count: { select: { sales: true } } },
      }),
    ]);

    res.json({
      success: true,
      data: {
        invoices: invoiceAll._count._all,
        invoicesThisMonth: invoiceMonth._count._all,
        salesTotal: invoiceAll._sum.totalSell || 0,
        salesThisMonth: invoiceMonth._sum.totalSell || 0,
        profitTotal: invoiceAll._sum.totalProfit || 0,
        refundsProcessed: refunds,
        paymentsRecorded: payments,
        recent: recent.map((r) => ({
          id: r.id,
          invoiceNo: r.invoiceNo,
          date: r.saleDate,
          total: r.totalSell,
          items: r._count.sales,
          branch: r.branch?.code || r.branch?.name || null,
        })),
      },
    });
  } catch (err) {
    console.error("Profile stats error:", err);
    res.status(500).json({ success: false, error: "Failed to load your activity" });
  }
});

export default router;