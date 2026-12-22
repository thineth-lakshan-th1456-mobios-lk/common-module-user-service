import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AddressType } from '../common/enums/address-type.enum';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import { InternalServiceGuard } from '../common/guards/internal-service.guard';
import {
  ListUserAddressesQueryDto,
  UserAddressResponseDto,
} from '../dto/user-address.dto';
import { UserAddressesService } from '../services/user-addresses.service';

@ApiTags('Internal User Addresses')
@ApiHeader({
  name: 'x-service-token',
  required: true,
  description: 'Internal service-to-service shared token',
})
@Controller('v1/users/:userId/addresses')
@UseGuards(InternalServiceGuard)
@UseFilters(ApiExceptionFilter)
export class UsersInternalAddressesController {
  constructor(private readonly userAddressesService: UserAddressesService) {}

  @Get()
  @ResponseMessage('User addresses retrieved successfully')
  @ApiOperation({
    summary: 'Internal: list all addresses for a target user',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid' })
  @ApiQuery({
    name: 'addressType',
    required: false,
    enum: AddressType,
    description: 'Optional filter by address type (SHIPPING, BILLING, BOTH)',
  })
  @ApiResponse({
    status: 200,
    description: 'User addresses retrieved successfully',
    type: UserAddressResponseDto,
    isArray: true,
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid userId UUID or addressType query parameter',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid x-service-token header',
  })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 404, description: 'Target user was not found' })
  @ApiResponse({ status: 409, description: 'Target user is not ACTIVE' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  @ApiResponse({
    status: 503,
    description: 'Internal service authentication is not configured',
  })
  async getAddressesByUserId(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Query() query: ListUserAddressesQueryDto,
  ): Promise<UserAddressResponseDto[]> {
    return this.userAddressesService.getAddressesByUserId(
      userId,
      query.addressType,
    );
  }

  @Get(':addressId')
  @ResponseMessage('User address retrieved successfully')
  @ApiOperation({
    summary: 'Internal: get a single address by userId and addressId',
  })
  @ApiParam({ name: 'userId', type: String, format: 'uuid' })
  @ApiParam({ name: 'addressId', type: String, format: 'uuid' })
  @ApiResponse({
    status: 200,
    description: 'User address retrieved successfully',
    type: UserAddressResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Invalid userId or addressId UUID' })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid x-service-token header',
  })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({
    status: 404,
    description:
      'User or address not found, or address belongs to another user',
  })
  @ApiResponse({ status: 409, description: 'Target user is not ACTIVE' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  @ApiResponse({
    status: 503,
    description: 'Internal service authentication is not configured',
  })
  async getAddressByIdForUser(
    @Param('userId', new ParseUUIDPipe()) userId: string,
    @Param('addressId', new ParseUUIDPipe()) addressId: string,
  ): Promise<UserAddressResponseDto> {
    return this.userAddressesService.getAddressByIdForUser(userId, addressId);
  }
}
