import { Router } from 'express';
import { agentController } from '../controllers/agent.controller';

const router = Router();

router.post('/', agentController.create.bind(agentController));
router.get('/', agentController.getAll.bind(agentController));
router.get('/:id', agentController.getById.bind(agentController));

export default router;
