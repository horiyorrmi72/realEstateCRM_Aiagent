import { Router, type Request } from "express";
import { z } from "zod";
import { INDUSTRIES } from "../../config/industries";
import { authOf, tenantOf } from "../../core/auth/context";
import { authenticate, requireRole } from "../../core/auth/middleware";
import { FEATURE_KEYS } from "../../core/features";
import { body, idParam, paginationSchema, query } from "../../core/http";
import { clientIp, rateLimit } from "../../core/rateLimit";
import { eq } from "drizzle-orm";
import { withSystem } from "../../db/tenant";
import { forbidden } from "../../lib/errors";
import * as auth from "./auth.service";
import * as rolesService from "./roles.service";
import * as usersService from "./users.service";
import { users } from "./identity.schema";

const password = z.string().min(10, "Use at least 10 characters").max(200);
const personName = z.string().trim().min(1).max(80);

/* ------------------------------ /api/auth (public) ------------------------- */

export const authRouter = Router();

// Login throttling: tight per account (stops password guessing on one account), loose per IP
// (an office behind one connection must not lock its whole team out).
const emailOf = (req: Request) => (typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase().slice(0, 320) : "-");
const loginPerAccount = rateLimit({
  windowMs: 15 * 60_000,
  max: 10,
  key: (req) => `login:${clientIp(req)}:${emailOf(req)}`,
});
const loginPerIp = rateLimit({ windowMs: 15 * 60_000, max: 100, key: (req) => `login-ip:${clientIp(req)}` });
const signupLimiter = rateLimit({ windowMs: 60 * 60_000, max: 10, key: (req) => `signup:${clientIp(req)}` });

const signupSchema = z.object({
  organization: z.object({
    name: z.string().trim().min(2).max(120),
    industry: z.enum(INDUSTRIES).default("generic"),
    features: z.array(z.enum(FEATURE_KEYS)).min(1, "Choose at least one feature"),
    timezone: z.string().optional(),
  }),
  admin: z.object({
    email: z.email(),
    password,
    firstName: personName,
    lastName: personName,
    phoneNumber: z.string().trim().max(30).optional(),
  }),
});

authRouter.post("/signup", signupLimiter, async (req, res) => {
  res.status(201).json({ data: await auth.signup(body(req, signupSchema)) });
});

authRouter.post("/login", loginPerIp, loginPerAccount, async (req, res) => {
  const { email, password: pw } = body(req, z.object({ email: z.email(), password: z.string().min(1).max(200) }));
  res.json({ data: await auth.login(email, pw) });
});

authRouter.get("/me", authenticate, async (req, res) => {
  const a = authOf(req);
  const [user] = await withSystem((tx) =>
    tx.select(usersService.publicUserColumns).from(users).where(eq(users.id, a.userId)).limit(1)
  );
  res.json({ data: { user, organization: a.organization, impersonating: a.impersonating } });
});

authRouter.post("/change-password", authenticate, async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  const input = body(req, z.object({ currentPassword: z.string().min(1), newPassword: password }));
  await usersService.changeOwnPassword(organizationId, userId, input.currentPassword, input.newPassword);
  res.status(204).end();
});

/* -------------------------------- /api/users ------------------------------- */

export const usersRouter = Router();
const adminOnly = requireRole("admin");
const orgRole = z.enum(["admin", "user"]);
const departments = z
  .array(
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_-]{2,40}$/)
  )
  .max(20);

usersRouter.get("/", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const f = query(
    req,
    paginationSchema.extend({
      search: z.string().trim().min(1).optional(),
      role: orgRole.optional(),
      department: z.string().optional(),
      includeInactive: z.stringbool().optional(),
    })
  );
  res.json(await usersService.listUsers(organizationId, f));
});

usersRouter.get("/:id", async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.json({ data: await usersService.getUser(organizationId, idParam(req)) });
});

usersRouter.post("/", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  const input = body(
    req,
    z.object({
      email: z.email(),
      password,
      firstName: personName,
      lastName: personName,
      phoneNumber: z.string().trim().max(30).optional(),
      role: orgRole.default("user"),
      departments: departments.optional(),
    })
  );
  res.status(201).json({ data: await usersService.createUser(organizationId, input) });
});

usersRouter.patch("/:id", async (req, res) => {
  const t = tenantOf(req);
  const id = idParam(req);
  const isAdmin = t.role === "admin" || t.role === "super_admin";
  // Members may edit their own profile and availability; everything else is admin-only.
  const selfSchema = z.object({
    firstName: personName.optional(),
    lastName: personName.optional(),
    phoneNumber: z.string().trim().max(30).nullable().optional(),
    isAvailable: z.boolean().optional(),
  });
  const adminSchema = selfSchema.extend({
    role: orgRole.optional(),
    departments: departments.optional(),
    isActive: z.boolean().optional(),
  });
  if (!isAdmin && id !== t.userId) throw forbidden("Only admins can edit other users");
  const patch = isAdmin ? body(req, adminSchema) : body(req, selfSchema.strict());
  res.json({ data: await usersService.updateUser(t.organizationId, t.userId, id, patch) });
});

usersRouter.delete("/:id", adminOnly, async (req, res) => {
  const t = tenantOf(req);
  await usersService.deleteUser(t.organizationId, t.userId, idParam(req));
  res.status(204).end();
});

usersRouter.put("/:id/roles", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  const { roleIds } = body(req, z.object({ roleIds: z.array(z.uuid()).max(50) }));
  await usersService.setUserRoles(organizationId, idParam(req), roleIds);
  res.status(204).end();
});

/* -------------------------------- /api/roles ------------------------------- */

export const rolesRouter = Router();

const permissionSchema = z.object({
  module: z.enum(rolesService.PERMISSION_MODULES),
  create: z.boolean().default(false),
  view: z.boolean().default(false),
  update: z.boolean().default(false),
  delete: z.boolean().default(false),
});
const roleSchema = z.object({
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).optional(),
  permissions: z.array(permissionSchema).optional(),
});

rolesRouter.get("/", async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.json({ data: await rolesService.listRoles(organizationId) });
});

rolesRouter.post("/", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.status(201).json({ data: await rolesService.createRole(organizationId, body(req, roleSchema)) });
});

rolesRouter.patch("/:id", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.json({ data: await rolesService.updateRole(organizationId, idParam(req), body(req, roleSchema.partial())) });
});

rolesRouter.delete("/:id", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  await rolesService.deleteRole(organizationId, idParam(req));
  res.status(204).end();
});
