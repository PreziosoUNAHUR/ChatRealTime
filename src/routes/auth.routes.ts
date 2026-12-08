import { Router } from 'express';
import { register, login } from '../controllers/auth.controller';

export const createAuthRouter = (): Router => {
  const router = Router();

  router.post('/register', register);
  router.post('/login', login);

  return router;
};

export default createAuthRouter();
