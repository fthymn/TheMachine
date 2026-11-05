import { Router } from 'express';
import { projectController } from '../controllers/project.controller';
import { roomController } from '../controllers/room.controller';
import { streamController } from '../controllers/stream.controller';
import { audioController } from '../controllers/audio.controller';

const router = Router();

router.post('/', projectController.create.bind(projectController));
router.get('/', projectController.getAll.bind(projectController));
router.get('/:id', projectController.getById.bind(projectController));
router.post('/:id/team', projectController.assignTeam.bind(projectController));
router.get('/:id/workspace', projectController.getWorkspace.bind(projectController));

/* --- Live room (Sprint 2) --- */
router.get('/:id/room', roomController.getRoom.bind(roomController));
router.post('/:id/room/messages', roomController.dispatch.bind(roomController));
router.patch('/:id/room/audio', roomController.setAudio.bind(roomController));
router.get('/:id/room/stream', streamController.stream.bind(streamController));

/* --- Audio (Sprint 6) --- */
router.post('/:id/audio/token', audioController.issueToken.bind(audioController));
router.post('/:id/audio/start', audioController.start.bind(audioController));
router.post('/:id/audio/stop', audioController.stop.bind(audioController));

export default router;
