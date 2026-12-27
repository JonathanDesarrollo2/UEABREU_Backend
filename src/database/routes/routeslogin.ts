import { Router } from "express";
import { body, param, query } from "express-validator"; 
import { validateRoutes } from "../../middleware/validateRoutes";
import { User } from "../../controllers/UserController"; // Ajusta la ruta según tu estructura
import { loginLimiter } from "../../utility/loginLimiter";
import { authsession } from "../../utility/authsession";
import { AdminPasswordController } from "../../controllers/AdminPasswordController";
import { AccountController } from "../../controllers/AccountController";
import { AdminRunProntoPagoController } from "../../controllers/admin-run-pronto-pago-controller";
import { AdminBackfillAugust2027Controller } from "../../controllers/admin-backfill-august-2027-controller";
import { AdminFeeItemsMigrationController } from "../../controllers/admin-fee-items-migration-controller";

const RouterUser = Router();

// Crear usuario
RouterUser.post('/adduser' 
    ,authsession
    ,body('usermail')
        .notEmpty().withMessage('Es requerido ingresar el email del Usuario')
        .isEmail().withMessage('Es requerido ingresar un Email Valido')
        .isLength({ min: 8, max: 250 }).withMessage('El Email debe contener entre 8 y 250 caracteres')
    ,body('userlogin')
        .notEmpty().withMessage('Es requerido ingresar el login del Usuario')
        .isLength({ min: 4, max: 100 }).withMessage('El login debe contener entre 4 y 100 caracteres')
    ,body('username')
        .optional()
        .isLength({ min: 4, max: 200 }).withMessage('El nombre debe contener entre 4 y 200 caracteres')
    ,body('userpass')
        .notEmpty().withMessage('Es requerido ingresar la contraseña del Usuario')
        .isLength({min:6, max: 200 }).withMessage('Es requerido una contraseña con minimo 6 caracteres')
    ,body('userrepass')
        .notEmpty().withMessage('Es requerido ingresar la contraseña de confirmación del Usuario')
        .isLength({min:6, max: 200 }).withMessage('Es requerido una contraseña con minimo 6 caracteres')
    ,body('nivel')
        .optional()
        .isInt({ min: 1 }).withMessage('El nivel debe ser un número entero mayor a 0')
    ,body('phone').optional().isString().isLength({ min: 7, max: 20 })
    ,body('identityCard').optional().isString().isLength({ min: 5, max: 20 })
    ,User.adduser
);

// Lista paginada de usuarios
RouterUser.get('/listpag',
    authsession,
    query('page')
        .optional()
        .isNumeric().withMessage('La página debe ser un valor numérico')
        .toInt(),
    query('limit')
        .optional()
        .isNumeric().withMessage('El límite debe ser un valor numérico')
        .toInt(),
    query('idBus')
        .optional()
        .isNumeric().withMessage('La idBus debe ser un valor numérico')
        .toInt(),
    query('DeBus')
        .optional()
        .isString().withMessage('El parámetro de búsqueda debe ser un texto'),
    query('nivelFilter')
        .optional()
        .isString().withMessage('El filtro de nivel debe ser un texto')
        .isIn(['all', '1', '2', '3', '4', '5', '6', '7']).withMessage('El filtro de nivel debe ser: all, 1, 2, 3, 4, 5, 6 o 7'),
    validateRoutes,
    User.getPaginatedlogin
);

// Eliminar usuario
RouterUser.post('/removelogin',
    authsession,
    body('id')
        .notEmpty().withMessage('Es requerido ingresar el id del Usuario'),
    body('userlogin')
        .notEmpty().withMessage('Es requerido ingresar el login del Usuario'),
    validateRoutes,
    User.removelogin
);

// Actualizar usuario
RouterUser.post('/updatelogin',
    authsession,
    body('id')
        .notEmpty().withMessage('Es requerido ingresar el id del Usuario'),
    body('usermail')
        .optional()
        .isEmail().withMessage('Debe ser un email válido')
        .isLength({ min: 8, max: 250 }).withMessage('El Email debe contener entre 8 y 250 caracteres'),
    body('userlogin')
        .optional()
        .isLength({ min: 4, max: 100 }).withMessage('El login debe contener entre 4 y 100 caracteres'),
    body('username')
        .optional()
        .isLength({ min: 4, max: 200 }).withMessage('El nombre debe contener entre 4 y 200 caracteres'),
    body('userpass')
        .optional()
        .isLength({min:6, max: 200 }).withMessage('La contraseña debe tener mínimo 6 caracteres'),
    body('userstatus')
        .optional()
        .isBoolean().withMessage('El estado debe ser un valor booleano'),
    body('nivel')
        .optional()
        .isInt({ min: 1 }).withMessage('El nivel debe ser un número entero mayor a 0'),
    body('phone').optional().isString().isLength({ min: 7, max: 20 }),
    body('identityCard').optional().isString().isLength({ min: 5, max: 20 }),
    validateRoutes,
    User.updatelogin
);

// Iniciar sesión
RouterUser.post('/privateauth',
    //loginLimiter,
    body('usermail')
        .notEmpty().withMessage('Es requerido ingresar el correo del usuario')
        .isEmail().withMessage('Debe ser un email válido'),
    body('userpass')
        .notEmpty().withMessage('Es requerido ingresar la contraseña'),
    //validateRoutes,
    User.SesionIn
);

// Usuario activo en sesión
RouterUser.get('/onsession'
    , authsession
    , User.UserActive
);

RouterUser.get('/account', authsession, AccountController.getAccount);
RouterUser.post('/account/password-code', authsession, AccountController.requestPasswordCode);
RouterUser.post('/account/password', authsession, AccountController.resetPassword);

// Estadísticas del sistema
RouterUser.get('/statistics'
    , authsession
    , User.getStatistics
);

// Agregar estudiante a representante existente
RouterUser.post('/add-student',
    authsession,
    body('representativeId')
        .notEmpty().withMessage('ID del representante requerido')
        .isUUID().withMessage('ID inválido'),
    body('studentData.fullName')
        .notEmpty().withMessage('Nombre del estudiante requerido'),
    body('studentData.identityCard')
        .notEmpty().withMessage('Cédula del estudiante requerida'),
    body('studentData.birthDate')
        .notEmpty().withMessage('Fecha de nacimiento requerida'),
    validateRoutes,
    User.addStudentToRepresentative
);

// Eliminar estudiante
RouterUser.post('/remove-student',
    authsession,
    body('studentId')
        .notEmpty().withMessage('ID del estudiante requerido')
        .isUUID().withMessage('ID inválido'),
    body('representativeId')
        .notEmpty().withMessage('ID del representante requerido')
        .isUUID().withMessage('ID inválido'),
    validateRoutes,
    User.removeStudent
);

// Lista de estudiantes - RUTA NUEVA AGREGADA
RouterUser.get('/students/list',
    authsession,
    query('page').optional().isNumeric().toInt(),
    query('limit').optional().isNumeric().toInt(),
    query('status').optional().isString(),
    query('search').optional().isString(),
    validateRoutes,
    User.listStudents
);

// Estadísticas de usuarios (para dashboard)
RouterUser.get('/user-statistics',
    authsession,
    User.getUserStatistics
);
RouterUser.put('/students/:id/exoneration',
  authsession,
  param('id').isUUID().withMessage('ID inválido'),
  body('exonerationPercent').isFloat({ min: 0, max: 100 }).withMessage('Porcentaje entre 0 y 100'),
  validateRoutes,
  User.updateExoneration
);

// ========== NUEVA RUTA: Actualizar sección del estudiante ==========
RouterUser.put('/students/:id/section',
  authsession,
  param('id').isUUID().withMessage('ID de estudiante inválido'),
  body('section')
    .notEmpty().withMessage('La sección es requerida')
    .isString().isLength({ min: 1, max: 10 }).withMessage('Sección inválida (máx. 10 caracteres)'),
  validateRoutes,
  User.updateSection   // ← este método debes haberlo añadido antes en UserController
);

RouterUser.post('/impersonate/:id',
  authsession,
  param('id').isUUID().withMessage('ID de usuario inválido'),
  validateRoutes,
  User.impersonate
);

RouterUser.post('/admin-password/set',
  authsession,
  body('password').isString().isLength({ min: 12 }).withMessage('La contraseña debe tener al menos 12 caracteres'),
  validateRoutes,
  AdminPasswordController.setPassword
);

RouterUser.get('/admin-password/status',
  authsession,
  AdminPasswordController.checkPasswordStatus
);

RouterUser.get('/:id',
  authsession,
  param('id').isUUID().withMessage('ID inválido'),
  validateRoutes,
  User.getUserById
);











RouterUser.post('/admin/run-pronto-pago',
  authsession,
  body('password').notEmpty().withMessage('Contraseña requerida'),
  validateRoutes,
  AdminRunProntoPagoController.run
);
RouterUser.post('/admin/backfill-august-2027-remaining',
  authsession,
  AdminBackfillAugust2027Controller.backfillAugust2027Remaining
);
RouterUser.post('/admin/migrate-fee-items',
  authsession,
  AdminFeeItemsMigrationController.migrateLegacyItems
);
export default RouterUser;