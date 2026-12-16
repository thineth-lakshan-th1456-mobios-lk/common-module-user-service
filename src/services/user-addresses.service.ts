import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Not, Repository } from 'typeorm';
import { ApiErrorException } from '../common/errors/api-error.exception';
import { AddressType } from '../common/enums/address-type.enum';
import { AddressBookConfig } from '../config/address-book.config';
import { UserAddress } from '../database/entities/user-address.entity';
import { UserEntity } from '../database/entities/user.entity';
import {
  CreateUserAddressDto,
  UpdateUserAddressDto,
  UserAddressResponseDto,
} from '../dto/user-address.dto';

@Injectable()
export class UserAddressesService {
  private readonly logger = new Logger(UserAddressesService.name);

  constructor(
    @InjectRepository(UserAddress)
    private readonly addressRepository: Repository<UserAddress>,
    @InjectRepository(UserEntity)
    private readonly userRepository: Repository<UserEntity>,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly addressBookConfig: AddressBookConfig,
  ) {}

  private async lockActiveUser(
    manager: EntityManager,
    userId: string,
  ): Promise<UserEntity> {
    const user = await manager.findOne(UserEntity, {
      where: { id: userId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!user || user.deletedAt !== null) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'USER_NOT_FOUND',
        'User was not found',
      );
    }

    if (user.status !== 'ACTIVE') {
      throw new ApiErrorException(
        HttpStatus.CONFLICT,
        'INVALID_ACCOUNT_STATE',
        `User addresses cannot be accessed or modified when status is ${user.status}`,
      );
    }

    return user;
  }

  private async ensureActiveUserRead(userId: string): Promise<void> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      select: { id: true, status: true, deletedAt: true },
    });

    if (!user || user.deletedAt !== null) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'USER_NOT_FOUND',
        'User was not found',
      );
    }

    if (user.status !== 'ACTIVE') {
      throw new ApiErrorException(
        HttpStatus.CONFLICT,
        'INVALID_ACCOUNT_STATE',
        `User addresses cannot be accessed when status is ${user.status}`,
      );
    }
  }

  private async fetchAddresses(
    userId: string,
    addressType?: AddressType,
  ): Promise<UserAddressResponseDto[]> {
    const where = addressType ? { userId, addressType } : { userId };
    const rows = await this.addressRepository.find({
      where,
      order: { isDefault: 'DESC', createdAt: 'DESC' },
    });
    return rows.map((row) => UserAddressResponseDto.fromEntity(row));
  }

  private async fetchAddressById(
    userId: string,
    addressId: string,
  ): Promise<UserAddressResponseDto> {
    const row = await this.addressRepository.findOne({
      where: { id: addressId, userId },
    });
    if (!row) {
      throw new ApiErrorException(
        HttpStatus.NOT_FOUND,
        'ADDRESS_NOT_FOUND',
        'Address was not found',
      );
    }
    return UserAddressResponseDto.fromEntity(row);
  }

  private handleUniqueDefaultViolation(error: unknown): never {
    const driverError = (
      error as { driverError?: { code?: string; constraint?: string } }
    )?.driverError;
    if (
      driverError?.code === '23505' &&
      driverError?.constraint === 'uq_user_default_address'
    ) {
      throw new ApiErrorException(
        HttpStatus.CONFLICT,
        'DEFAULT_ADDRESS_CONFLICT',
        'Concurrent default address conflict; please retry',
      );
    }
    throw error;
  }

  async createAddress(
    userId: string,
    dto: CreateUserAddressDto,
  ): Promise<UserAddressResponseDto> {
    try {
      const saved = await this.dataSource.transaction(async (manager) => {
        await this.lockActiveUser(manager, userId);

        const existingCount = await manager.count(UserAddress, {
          where: { userId },
        });
        const maxAddresses = this.addressBookConfig.getMaxAddresses();
        if (existingCount >= maxAddresses) {
          throw new ApiErrorException(
            HttpStatus.BAD_REQUEST,
            'MAX_ADDRESSES_EXCEEDED',
            `Maximum limit of ${maxAddresses} addresses reached`,
          );
        }

        const isFirstAddress = existingCount === 0;
        const shouldBeDefault = isFirstAddress || Boolean(dto.isDefault);

        if (shouldBeDefault && !isFirstAddress) {
          await manager.update(
            UserAddress,
            { userId, isDefault: true },
            { isDefault: false },
          );
        }

        const entity = manager.create(UserAddress, {
          userId,
          label: dto.label,
          addressType: dto.addressType ?? AddressType.BOTH,
          recipientName: dto.recipientName,
          contactPhone: dto.contactPhone,
          line1: dto.line1,
          line2: dto.line2 ?? null,
          city: dto.city,
          state: dto.state ?? null,
          postalCode: dto.postalCode ?? null,
          countryCode: dto.countryCode,
          latitude:
            dto.latitude !== undefined && dto.latitude !== null
              ? String(dto.latitude)
              : null,
          longitude:
            dto.longitude !== undefined && dto.longitude !== null
              ? String(dto.longitude)
              : null,
          isDefault: shouldBeDefault,
        });

        return manager.save(UserAddress, entity);
      });

      this.logger.log(`Created address=${saved.id} for user=${userId}`);
      return UserAddressResponseDto.fromEntity(saved);
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      this.handleUniqueDefaultViolation(error);
    }
  }

  async getAddresses(
    userId: string,
    addressType?: AddressType,
  ): Promise<UserAddressResponseDto[]> {
    await this.ensureActiveUserRead(userId);
    return this.fetchAddresses(userId, addressType);
  }

  async getAddressById(
    userId: string,
    addressId: string,
  ): Promise<UserAddressResponseDto> {
    await this.ensureActiveUserRead(userId);
    return this.fetchAddressById(userId, addressId);
  }

  async getAddressesByUserId(
    userId: string,
    addressType?: AddressType,
  ): Promise<UserAddressResponseDto[]> {
    await this.ensureActiveUserRead(userId);
    return this.fetchAddresses(userId, addressType);
  }

  async getAddressByIdForUser(
    userId: string,
    addressId: string,
  ): Promise<UserAddressResponseDto> {
    await this.ensureActiveUserRead(userId);
    return this.fetchAddressById(userId, addressId);
  }

  async updateAddress(
    userId: string,
    addressId: string,
    dto: UpdateUserAddressDto,
  ): Promise<UserAddressResponseDto> {
    try {
      const updated = await this.dataSource.transaction(async (manager) => {
        await this.lockActiveUser(manager, userId);

        const address = await manager.findOne(UserAddress, {
          where: { id: addressId, userId },
        });
        if (!address) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'ADDRESS_NOT_FOUND',
            'Address was not found',
          );
        }

        if (dto.label !== undefined) address.label = dto.label;
        if (dto.addressType !== undefined)
          address.addressType = dto.addressType;
        if (dto.recipientName !== undefined)
          address.recipientName = dto.recipientName;
        if (dto.contactPhone !== undefined)
          address.contactPhone = dto.contactPhone;
        if (dto.line1 !== undefined) address.line1 = dto.line1;
        if (dto.line2 !== undefined) address.line2 = dto.line2;
        if (dto.city !== undefined) address.city = dto.city;
        if (dto.state !== undefined) address.state = dto.state;
        if (dto.postalCode !== undefined) address.postalCode = dto.postalCode;
        if (dto.countryCode !== undefined)
          address.countryCode = dto.countryCode;
        if (dto.latitude !== undefined) {
          address.latitude =
            dto.latitude === null ? null : String(dto.latitude);
        }
        if (dto.longitude !== undefined) {
          address.longitude =
            dto.longitude === null ? null : String(dto.longitude);
        }

        if (dto.isDefault === true && !address.isDefault) {
          await manager.update(
            UserAddress,
            { userId, isDefault: true, id: Not(addressId) },
            { isDefault: false },
          );
          address.isDefault = true;
        } else if (dto.isDefault === false && address.isDefault) {
          const replacement = await manager.findOne(UserAddress, {
            where: { userId, id: Not(addressId) },
            order: { createdAt: 'DESC', id: 'DESC' },
          });
          if (replacement) {
            address.isDefault = false;
            await manager.save(UserAddress, address);
            replacement.isDefault = true;
            await manager.save(UserAddress, replacement);
            return address;
          }
          // No other address exists; keep current address as default
          address.isDefault = true;
        }

        return manager.save(UserAddress, address);
      });

      this.logger.log(`Updated address=${updated.id} for user=${userId}`);
      return UserAddressResponseDto.fromEntity(updated);
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      this.handleUniqueDefaultViolation(error);
    }
  }

  async setDefaultAddress(
    userId: string,
    addressId: string,
  ): Promise<UserAddressResponseDto> {
    try {
      const updated = await this.dataSource.transaction(async (manager) => {
        await this.lockActiveUser(manager, userId);

        const address = await manager.findOne(UserAddress, {
          where: { id: addressId, userId },
        });
        if (!address) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'ADDRESS_NOT_FOUND',
            'Address was not found',
          );
        }

        if (address.isDefault) {
          return address;
        }

        await manager.update(
          UserAddress,
          { userId, isDefault: true, id: Not(addressId) },
          { isDefault: false },
        );
        address.isDefault = true;
        return manager.save(UserAddress, address);
      });

      this.logger.log(`Set default address=${updated.id} for user=${userId}`);
      return UserAddressResponseDto.fromEntity(updated);
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      this.handleUniqueDefaultViolation(error);
    }
  }

  async deleteAddress(userId: string, addressId: string): Promise<void> {
    try {
      await this.dataSource.transaction(async (manager) => {
        await this.lockActiveUser(manager, userId);

        const address = await manager.findOne(UserAddress, {
          where: { id: addressId, userId },
        });
        if (!address) {
          throw new ApiErrorException(
            HttpStatus.NOT_FOUND,
            'ADDRESS_NOT_FOUND',
            'Address was not found',
          );
        }

        const wasDefault = address.isDefault;
        await manager.delete(UserAddress, { id: addressId, userId });

        if (wasDefault) {
          const nextDefault = await manager.findOne(UserAddress, {
            where: { userId },
            order: { createdAt: 'DESC', id: 'DESC' },
          });
          if (nextDefault) {
            nextDefault.isDefault = true;
            await manager.save(UserAddress, nextDefault);
          }
        }
      });

      this.logger.log(`Deleted address=${addressId} for user=${userId}`);
    } catch (error) {
      if (error instanceof ApiErrorException) {
        throw error;
      }
      this.handleUniqueDefaultViolation(error);
    }
  }
}
