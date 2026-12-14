import { Role } from '../common/enums/role.enum';
import { TaglineController } from './tagline.controller';

describe('TaglineController', () => {
  it('exposes GET publicly and restricts PUT to admin roles', () => {
    expect(Reflect.getMetadata('isPublic', TaglineController.prototype.get)).toBe(
      true,
    );
    expect(
      Reflect.getMetadata('roles', TaglineController.prototype.update),
    ).toEqual([Role.superadmin, Role.subadmin]);
  });
});
