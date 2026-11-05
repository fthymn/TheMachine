import express, { Router } from 'express';
import { projectController } from '../controllers/project.controller';
import { roomController } from '../controllers/room.controller';
import { streamController } from '../controllers/stream.controller';
import { audioController } from '../controllers/audio.controller';
import { speechController } from '../controllers/speech.controller';

const router = Router();

/**
 * Audio arrives as raw bytes rather than multipart or base64: a
 * recording is already a binary blob, multipart would need a parser
 * dependency, and base64 would inflate every upload by a third.
 */
const rawAudio = express.raw({ type: 'audio/*', limit: '25mb' });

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

/* --- Voice input (Sprint 10). The raw body parser is mounted on this
   route only: every other route takes JSON. --- */
router.post(
  '/:id/room/voice',
  rawAudio,
  speechController.voice.bind(speechController),
);

export default router;
