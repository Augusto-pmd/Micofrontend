import { Request, Response, NextFunction } from 'express';
import { AuthenticatedRequest } from './requireAuth';

// CAJA DEL MES Y FEE: solo los dueños (decisión Augusto, 02/12/2026). Más estricto que requireStaff:
// ni comercial ni programador entran. El email tiene que estar VERIFICADO (nadie puede registrarse
// con una casilla ajena y pasar). Se amplía con la env OWNER_EMAILS.
const DEFAULT_OWNERS = ['am@micontainer.com', 'gf@micontainer.com', 'augustomn29@gmail.com'];

export function isOwner(email: string, verified: boolean): boolean {
  const extra = (process.env.OWNER_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const e = String(email || '').trim().toLowerCase();
  return !!e && verified === true && [...DEFAULT_OWNERS, ...extra].includes(e);
}

export function requireOwner(req: Request, res: Response, next: NextFunction): void {
  if (process.env.FUNCTIONS_EMULATOR === 'true') { next(); return; }
  const a = req as AuthenticatedRequest;
  if (isOwner(a.email, a.emailVerified)) { next(); return; }
  res.status(403).json({ error: 'Solo los dueños pueden ver la caja.' });
}
