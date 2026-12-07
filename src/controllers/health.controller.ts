import {
  Controller,
  Get,
  HttpStatus,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { RESPONSE_MESSAGES } from '../common/constants/response-messages';
import { ResponseMessage } from '../common/decorators/response-message.decorator';
import { DatabaseService } from '../database/database.service';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @ResponseMessage(RESPONSE_MESSAGES.HEALTH_OK.message)
  @ApiOperation({ summary: 'Service summary health check' })
  health() {
    return {
      status: 'ok',
      service: 'user-service',
    };
  }

  @Get('live')
  @ResponseMessage('Service process is alive')
  @ApiOperation({ summary: 'Liveness probe (no external dependencies)' })
  live() {
    return {
      status: 'ok',
      service: 'user-service',
    };
  }

  @Get('ready')
  @ResponseMessage('Service is ready to receive traffic')
  @ApiOperation({ summary: 'Readiness probe (verifies database connectivity)' })
  async ready() {
    try {
      await this.db.query('SELECT 1');
      return {
        status: 'ready',
        service: 'user-service',
        database: 'up',
      };
    } catch {
      throw new ServiceUnavailableException({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'Database is not reachable',
      });
    }
  }
}
