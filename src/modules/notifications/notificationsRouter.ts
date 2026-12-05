import { Router } from 'express';
import { getDb } from '../../db/connection.js';
import { requireAuth } from '../auth/authMiddleware.js';

const router = Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  const db = getDb();
  const user = req.authUser!;

  const rows = db
    .prepare(
      `
      SELECT n.*, p.name AS project_name
      FROM notifications n
      LEFT JOIN projects p ON p.id = n.project_id
      WHERE n.user_id = ?
      ORDER BY n.created_at DESC
      LIMIT 40
    `,
    )
    .all(user.id) as Array<Record<string, unknown>>;

  res.json({
    notifications: rows.map((n) => ({
      id: n.id as string,
      title: n.title as string,
      description: n.description as string,
      projectId: (n.project_id as string | null) ?? '',
      projectName: (n.project_name as string | null) ?? 'Agency',
      targetRoute: n.target_route as string,
      timestamp: n.created_at as string,
      read: Boolean(n.read_at),
      severity: n.severity as string,
    })),
  });
});

router.post('/:id/read', (req, res) => {
  const db = getDb();
  db.prepare(
    `UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?`,
  ).run(new Date().toISOString(), req.params.id, req.authUser!.id);
  res.json({ ok: true });
});

router.post('/read-all', (req, res) => {
  const db = getDb();
  db.prepare(
    `UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL`,
  ).run(new Date().toISOString(), req.authUser!.id);
  res.json({ ok: true });
});

export default router;
