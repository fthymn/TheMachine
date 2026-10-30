import { Router } from 'express';
import { projectController } from '../controllers/project.controller';

const router = Router();

router.post('/', projectController.create.bind(projectController));
router.get('/', projectController.getAll.bind(projectController));
router.get('/:id', projectController.getById.bind(projectController));
router.post('/:id/team', projectController.assignTeam.bind(projectController));
router.get('/:id/workspace', projectController.getWorkspace.bind(projectController));

export default router;
