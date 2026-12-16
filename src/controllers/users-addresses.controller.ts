import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AddressType } from '../common/enums/address-type.enum';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { ApiExceptionFilter } from '../common/filters/api-exception.filter';
import {
  AuthenticatedRequest,
  JwtAuthGuard,
} from '../common/guards/jwt-auth.guard';
import {
  CreateUserAddressDto,
  ListUserAddressesQueryDto,
  UpdateUserAddressDto,
  UserAddressResponseDto,
} from '../dto/user-address.dto';
import { UserAddressesService } from '../services/user-addresses.service';

@ApiTags('User Addresses')
@ApiBearerAuth()
@Controller('v1/users/me/addresses')
@UseGuards(JwtAuthGuard)
@UseFilters(ApiExceptionFilter)
export class UsersAddressesController {
  constructor(private readonly userAddressesService: UserAddressesService) {}

  @Get()
  @ResponseMessage('User addresses retrieved successfully')
  @ApiOperation({
    summary: 'List all addresses for the authenticated user',
  })
  @ApiQuery({
    name: 'addressType',
    required: false,
    enum: AddressType,
    description: 'Optional filter by address type (SHIPPING, BILLING, BOTH)',
  })
  @ApiResponse({
    status: 200,
    description:
      'Addresses retrieved successfully (default first, then newest)',
    type: UserAddressResponseDto,
    isArray: true,
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid addressType query parameter',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked Bearer access token',
  })
  @ApiResponse({ status: 404, description: 'Authenticated user was not found' })
  @ApiResponse({ status: 409, description: 'Authenticated user is not ACTIVE' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  async getAddresses(
    @Req() req: AuthenticatedRequest,
    @Query() query: ListUserAddressesQueryDto,
  ): Promise<UserAddressResponseDto[]> {
    return this.userAddressesService.getAddresses(
      req.user!.sub,
      query.addressType,
    );
  }

  @Get(':addressId')
  @ResponseMessage('User address retrieved successfully')
  @ApiOperation({
    summary: 'Get a single address by ID for the authenticated user',
  })
  @ApiParam({
    name: 'addressId',
    description: 'UUID of the address',
    format: 'uuid',
  })
  @ApiResponse({
    status: 200,
    description: 'Address retrieved successfully',
    type: UserAddressResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Malformed addressId UUID' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked Bearer access token',
  })
  @ApiResponse({
    status: 404,
    description:
      'Address or user not found, or address belongs to another user',
  })
  @ApiResponse({ status: 409, description: 'Authenticated user is not ACTIVE' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  async getAddressById(
    @Req() req: AuthenticatedRequest,
    @Param('addressId', new ParseUUIDPipe()) addressId: string,
  ): Promise<UserAddressResponseDto> {
    return this.userAddressesService.getAddressById(req.user!.sub, addressId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ResponseMessage('User address created successfully')
  @ApiOperation({
    summary: 'Create a new address for the authenticated user',
  })
  @ApiBody({ type: CreateUserAddressDto })
  @ApiResponse({
    status: 201,
    description: 'Address created successfully',
    type: UserAddressResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation error or USER_MAX_ADDRESSES limit exceeded',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked Bearer access token',
  })
  @ApiResponse({ status: 404, description: 'Authenticated user was not found' })
  @ApiResponse({
    status: 409,
    description: 'User is not ACTIVE or concurrent default address conflict',
  })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  async createAddress(
    @Req() req: AuthenticatedRequest,
    @Body() body: CreateUserAddressDto,
  ): Promise<UserAddressResponseDto> {
    return this.userAddressesService.createAddress(req.user!.sub, body);
  }

  @Patch(':addressId')
  @ResponseMessage('User address updated successfully')
  @ApiOperation({
    summary: 'Partially update an existing address for the authenticated user',
  })
  @ApiParam({
    name: 'addressId',
    description: 'UUID of the address',
    format: 'uuid',
  })
  @ApiBody({ type: UpdateUserAddressDto })
  @ApiResponse({
    status: 200,
    description: 'Address updated successfully',
    type: UserAddressResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid UUID, empty body, or validation error',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked Bearer access token',
  })
  @ApiResponse({
    status: 404,
    description:
      'Address or user not found, or address belongs to another user',
  })
  @ApiResponse({
    status: 409,
    description: 'User is not ACTIVE or concurrent default address conflict',
  })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  async updateAddress(
    @Req() req: AuthenticatedRequest,
    @Param('addressId', new ParseUUIDPipe()) addressId: string,
    @Body() body: UpdateUserAddressDto,
  ): Promise<UserAddressResponseDto> {
    return this.userAddressesService.updateAddress(
      req.user!.sub,
      addressId,
      body,
    );
  }

  @Patch(':addressId/default')
  @ResponseMessage('Default user address updated successfully')
  @ApiOperation({
    summary: 'Set an address as the default address (idempotent)',
  })
  @ApiParam({
    name: 'addressId',
    description: 'UUID of the address',
    format: 'uuid',
  })
  @ApiResponse({
    status: 200,
    description: 'Default address updated successfully',
    type: UserAddressResponseDto,
  })
  @ApiResponse({ status: 400, description: 'Malformed addressId UUID' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked Bearer access token',
  })
  @ApiResponse({
    status: 404,
    description:
      'Address or user not found, or address belongs to another user',
  })
  @ApiResponse({
    status: 409,
    description: 'User is not ACTIVE or concurrent default address conflict',
  })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  async setDefaultAddress(
    @Req() req: AuthenticatedRequest,
    @Param('addressId', new ParseUUIDPipe()) addressId: string,
  ): Promise<UserAddressResponseDto> {
    return this.userAddressesService.setDefaultAddress(
      req.user!.sub,
      addressId,
    );
  }

  @Delete(':addressId')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('User address deleted successfully')
  @ApiOperation({
    summary: 'Delete an address for the authenticated user',
  })
  @ApiParam({
    name: 'addressId',
    description: 'UUID of the address',
    format: 'uuid',
  })
  @ApiResponse({
    status: 200,
    description: 'Address deleted successfully',
  })
  @ApiResponse({ status: 400, description: 'Malformed addressId UUID' })
  @ApiResponse({
    status: 401,
    description: 'Missing, invalid, expired, or revoked Bearer access token',
  })
  @ApiResponse({
    status: 404,
    description:
      'Address or user not found, or address belongs to another user',
  })
  @ApiResponse({ status: 409, description: 'Authenticated user is not ACTIVE' })
  @ApiResponse({ status: 500, description: 'Internal server error' })
  async deleteAddress(
    @Req() req: AuthenticatedRequest,
    @Param('addressId', new ParseUUIDPipe()) addressId: string,
  ): Promise<null> {
    await this.userAddressesService.deleteAddress(req.user!.sub, addressId);
    return null;
  }
}
