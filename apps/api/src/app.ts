import 'reflect-metadata';
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AdminGuard, AdminProductsController, AdminProductsService } from './admin';
import { AuthController, AuthService, noStore } from './auth';
import { CartController, CartService, CustomerGuard } from './cart';
import { CatalogController, CatalogService } from './catalog';
import { Database } from './database';
import { ProductsOrm } from './products-orm';
import { OrderService, OrdersController } from './orders';
import { PaymentReconcileScheduler, PaymentService, PaymentsController } from './payments';
import { ReservationExpiryScheduler, ReservationExpiryService } from './reservation-expiry';
import { AdminOrdersController, ShipmentService } from './shipments';
import { ShippingFeeConfig } from './shipping';
import { StockAdjustmentsController, StockAdjustmentsService } from './stock-adjustments';
import { TossClient } from './toss';
import { DeliveryTrackerClient } from './delivery-tracker';
import { ShipmentNotificationScheduler, ShipmentNotificationService } from './shipment-notifications';
import { SolapiClient } from './solapi';

@Module({
  controllers: [CatalogController, AuthController, AdminProductsController, StockAdjustmentsController, CartController, OrdersController, PaymentsController, AdminOrdersController],
  providers: [
    Database, ProductsOrm, CatalogService, AuthService, AdminProductsService, StockAdjustmentsService, AdminGuard, CartService, CustomerGuard,
    OrderService, ReservationExpiryService, ReservationExpiryScheduler, ShippingFeeConfig, TossClient, PaymentService, PaymentReconcileScheduler, ShipmentService,
    DeliveryTrackerClient, SolapiClient, ShipmentNotificationService, ShipmentNotificationScheduler,
  ],
})
export class AppModule implements NestModule {
  /** 인증·관리자·장바구니·주문 응답은 성공·실패 모두 브라우저와 중간 캐시에 저장되지 않게 합니다. 공개 상품 API는 대상이 아닙니다. */
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(noStore).forRoutes(AuthController, AdminProductsController, StockAdjustmentsController, CartController, OrdersController, PaymentsController, AdminOrdersController);
  }
}

/** 실행 앱과 인증 테스트가 같은 모듈 구성을 씁니다. */
export async function createApp() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  app.setGlobalPrefix('api/v1');
  return app;
}
