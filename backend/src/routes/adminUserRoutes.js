const express = require('express');
const multer = require('multer');
const router = express.Router();
const {
  getUsers,
  getProdiList,
  createUser,
  downloadUserTemplate,
  importUsers,
  resetUserPassword,
  deleteUser,
} = require('../controllers/adminUserController');
const { verifyToken, requireRole } = require('../middlewares/authMiddleware');
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});
const parseUpload = (req, res, next) => upload.single('file')(req, res, (error) => {
  if (!error) return next();
  const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
  return res.status(status).json({
    success: false,
    message: status === 413 ? 'Ukuran file maksimal 5 MB.' : 'File upload tidak valid.',
  });
});

// Semua rute admin user dilindungi token + role admin
router.use(verifyToken, requireRole('admin'));

router.get('/template', downloadUserTemplate);
router.post('/import', parseUpload, importUsers);
router.get('/', getUsers);
router.get('/meta/prodi', getProdiList);
router.post('/', createUser);
router.post('/:id/reset-password', resetUserPassword);
router.delete('/:id', deleteUser);

module.exports = router;
